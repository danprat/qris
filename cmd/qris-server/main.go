// Command qris-server mengekspos library ini sebagai HTTP API JSON, plus alur lengkap
// QRIS statis → QRIS dinamis → verifikasi pembayaran dari notifikasi.
package main

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"io"
	"log"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/saquone/qris"
	"github.com/saquone/qris/catalog"
	"github.com/saquone/qris/notif"
	"github.com/saquone/qris/qrimage"
	"github.com/saquone/qris/webhook"
)

const (
	maxJSON  = 1 << 20 // 1 MB
	maxImage = 5 << 20 // 5 MB
)

//go:embed openapi.yaml
var openapiSpec []byte

//go:embed dashboard.html
var dashboardHTML []byte

// Swagger UI diambil dari CDN (versi dipin) supaya repo tidak menyimpan ~3 MB aset.
const docsHTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>qris-server API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.32.12/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.32.12/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url: "openapi.yaml", dom_id: "#ui"})</script>
</body></html>`

func newAPIKey() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return "qris_" + hex.EncodeToString(b), nil
}

func (s *server) allowCharge(key string, now time.Time) bool {
	s.rateMu.Lock()
	defer s.rateMu.Unlock()
	hits := s.rateHits[key]
	cut := now.Add(-s.requestWindow)
	kept := hits[:0]
	for _, t := range hits {
		if t.After(cut) {
			kept = append(kept, t)
		}
	}
	if len(kept) >= s.requestLimit {
		s.rateHits[key] = kept
		return false
	}
	s.rateHits[key] = append(kept, now)
	return true
}

type server struct {
	store            *Store
	parser           *notif.Parser
	secret           string
	qrisDir          string
	pendingTotal     int
	pendingPerAmount int
	requestLimit     int
	requestWindow    time.Duration
	rateMu           sync.Mutex
	rateHits         map[string][]time.Time
}

func main() {
	addr := flag.String("addr", ":8080", "alamat listen")
	secret := flag.String("secret", "", "secret HMAC untuk /notification (kosong = tanda tangan tidak diperiksa)")
	patternsFile := flag.String("patterns", "", "berkas pola regex nominal, satu per baris (default: katalog bawaan)")
	dbPath := flag.String("db", "qris.db", "berkas SQLite")
	qrisDir := flag.String("qris-dir", "qris-images", "folder penyimpan gambar QRIS statis yang diunggah")
	pendingTotal := flag.Int("pending-total", 100, "maksimal pending charge per merchant")
	pendingPerAmount := flag.Int("pending-per-amount", 5, "maksimal pending charge per nominal dasar")
	requestLimit := flag.Int("charge-rate", 10, "maksimal pembuatan charge per API key per window")
	catalogFile := flag.String("catalog", "", "berkas katalog gateway JSON (default: katalog bawaan)")
	flag.Parse()

	store, err := OpenStore(*dbPath)
	if err != nil {
		log.Fatalf("gagal membuka %s: %v", *dbPath, err)
	}
	defer store.Close()
	if err := os.MkdirAll(*qrisDir, 0o755); err != nil {
		log.Fatalf("gagal menyiapkan %s: %v", *qrisDir, err)
	}

	catalogJSON := catalog.Raw()
	if *catalogFile != "" {
		b, err := os.ReadFile(*catalogFile)
		if err != nil {
			log.Fatalf("gagal membaca %s: %v", *catalogFile, err)
		}
		var check []catalog.Gateway
		if err := json.Unmarshal(b, &check); err != nil || len(check) == 0 {
			log.Fatalf("katalog %s tidak valid: %v", *catalogFile, err)
		}
		catalogJSON = b
		log.Printf("katalog dari %s (%d gateway)", *catalogFile, len(check))
	}

	// Tanpa -patterns, pakai katalog — server berguna sejak perintah pertama.
	var parser *notif.Parser
	if *patternsFile != "" {
		raw, e := os.ReadFile(*patternsFile)
		if e != nil {
			log.Fatalf("gagal membaca %s: %v", *patternsFile, e)
		}
		if parser, err = notif.NewFromTemplate(string(raw)); err != nil {
			log.Fatalf("pola di %s tidak ada yang valid: %v", *patternsFile, err)
		}
		log.Printf("pola nominal dari %s", *patternsFile)
	} else if parser, err = catalog.Parser(); err != nil {
		log.Fatalf("katalog bawaan rusak: %v", err)
	}
	if *secret == "" {
		log.Print("PERINGATAN: -secret kosong, tanda tangan /notification TIDAK diperiksa")
	}

	s := &server{store: store, parser: parser, secret: *secret, qrisDir: *qrisDir, pendingTotal: *pendingTotal, pendingPerAmount: *pendingPerAmount, requestLimit: *requestLimit, requestWindow: time.Minute, rateHits: make(map[string][]time.Time)}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write(dashboardHTML)
	})
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		write(w, http.StatusOK, map[string]any{"status": "ok"})
	})

	// Katalog gateway: aplikasi Android mengambil daftar aplikasi yang didukung + pola parsernya
	// dari sini, lalu menyimpannya untuk dipakai offline.
	mux.HandleFunc("GET /gateways", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Write(catalogJSON)
	})

	mux.HandleFunc("GET /openapi.yaml", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/yaml")
		w.Write(openapiSpec)
	})
	mux.HandleFunc("GET /docs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Write([]byte(docsHTML))
	})

	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			_ = s.store.ExpireDue(time.Now().UnixMilli())
		}
	}()

	mux.HandleFunc("POST /to-dynamic", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Payload string `json:"payload"`
			Amount  int64  `json:"amount"`
		}
		if !read(w, r, &req) {
			return
		}
		out, err := qris.ToDynamic(req.Payload, req.Amount)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, http.StatusOK, map[string]any{"payload": out})
	})

	mux.HandleFunc("POST /validate", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Payload string `json:"payload"`
		}
		if !read(w, r, &req) {
			return
		}
		res := map[string]any{"valid": true, "error": nil}
		if err := qris.ValidateStatic(req.Payload); err != nil {
			res["valid"], res["error"] = false, err.Error()
		}
		write(w, http.StatusOK, res)
	})

	mux.HandleFunc("POST /merchant", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Payload string `json:"payload"`
		}
		if !read(w, r, &req) {
			return
		}
		write(w, http.StatusOK, map[string]any{"name": qris.ExtractMerchantName(req.Payload)})
	})

	// Body = bytes gambar mentah (PNG/JPEG), bukan JSON.
	mux.HandleFunc("POST /decode", func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(io.LimitReader(r.Body, maxImage))
		if err != nil {
			fail(w, err)
			return
		}
		payload, err := qrimage.Decode(data)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, http.StatusOK, map[string]any{"payload": payload})
	})

	mux.HandleFunc("POST /parse", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Patterns []string `json:"patterns"`
			Text     string   `json:"text"`
		}
		if !read(w, r, &req) {
			return
		}
		p, err := notif.New(req.Patterns)
		if err != nil {
			fail(w, err)
			return
		}
		amount, err := p.ParseAmount(req.Text)
		if err != nil {
			fail(w, err)
			return
		}
		write(w, http.StatusOK, map[string]any{"amount": amount})
	})

	s.registerQRIS(mux)
	mux.HandleFunc("POST /notification", s.handleNotification)

	mux.HandleFunc("GET /notifications", func(w http.ResponseWriter, r *http.Request) {
		list, err := store.Notifications(limitParam(r, 50, 500))
		if err != nil {
			fail(w, err)
			return
		}
		write(w, http.StatusOK, map[string]any{"notifications": list})
	})

	// Gambar QRIS yang diunggah — supaya dashboard/aplikasi bisa menampilkannya lagi.
	mux.Handle("GET /qris-images/", http.StripPrefix("/qris-images/", http.FileServer(http.Dir(*qrisDir))))

	log.Printf("data di %s, gambar QRIS di %s", *dbPath, *qrisDir)
	log.Printf("qris-server listen di %s — dokumentasi di %s/docs", *addr, *addr)
	log.Fatal(http.ListenAndServe(*addr, mux))
}

// handleNotification menerima payload aplikasi listener Android, mengekstrak nominal, lalu
// MENCOCOKKANNYA dengan tagihan pending — inilah verifikasi pembayarannya.
func (s *server) handleNotification(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxJSON))
	if err != nil {
		fail(w, err)
		return
	}
	if s.secret != "" && !webhook.Verify(s.secret, r.Header.Get(webhook.DefaultHeader), body) {
		write(w, http.StatusUnauthorized, map[string]any{"error": "tanda tangan tidak cocok"})
		return
	}
	var req struct {
		PackageName string `json:"package_name"`
		Title       string `json:"title"`
		Text        string `json:"text"`
		PostedAt    int64  `json:"posted_at"`
	}
	if err := json.Unmarshal(body, &req); err != nil {
		fail(w, err)
		return
	}

	res := map[string]any{
		"package_name": req.PackageName,
		"posted_at":    req.PostedAt,
		"matched":      false,
		"amount":       nil,
		"charge_id":    nil,
		"verified":     false,
	}

	// Nominal tak terbaca BUKAN error: notifikasi promo ikut terkirim dan harus dijawab 2xx,
	// kalau tidak aplikasi mengirim ulang selamanya.
	var amount, chargeID *int64
	if a, err := s.parser.ParseAmount(req.Title + " " + req.Text); err == nil {
		amount = &a
		res["matched"], res["amount"] = true, a

		now := time.Now().UnixMilli()
		if err := s.store.ExpireDue(now); err != nil {
			log.Printf("gagal meng-expire tagihan: %v", err)
		}
		if id, err := s.store.MatchCharge(a, now); err != nil {
			log.Printf("gagal mencocokkan tagihan: %v", err)
		} else if id > 0 {
			chargeID = &id
			res["charge_id"], res["verified"] = id, true
		}
	}

	n := Notification{
		PackageName: req.PackageName, Title: req.Title, Text: req.Text,
		PostedAt: req.PostedAt, Amount: amount, ChargeID: chargeID,
	}
	if err := s.store.SaveNotification(n); err != nil {
		log.Printf("gagal menyimpan notifikasi: %v", err)
	}
	write(w, http.StatusOK, res)
}
