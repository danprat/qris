// Package notif mengekstrak nominal dari teks notifikasi bank/e-wallet.
package notif

import (
	"errors"
	"regexp"
	"strconv"
	"strings"
)

var (
	ErrNoMatch   = errors.New("nominal tidak ditemukan di notifikasi")
	ErrNoPattern = errors.New("tidak ada pola parser yang valid")
)

// Parser aman dipakai bersamaan dari banyak goroutine.
type Parser struct{ res []*regexp.Regexp }

// New mengompilasi pola parser. Tiap pola wajib punya satu capture group berisi
// angka nominal. Pola dicoba berurutan — format teks bank berubah sewaktu-waktu,
// jadi pola lama disimpan di belakang sebagai fallback. Pola yang gagal
// dikompilasi dilewati; error hanya kalau tak ada satu pun yang bisa dipakai.
func New(patterns []string) (*Parser, error) {
	var res []*regexp.Regexp
	for _, pat := range patterns {
		pat = strings.TrimSpace(pat)
		if pat == "" {
			continue
		}
		if re, err := regexp.Compile(pat); err == nil {
			res = append(res, re)
		}
	}
	if len(res) == 0 {
		return nil, ErrNoPattern
	}
	return &Parser{res: res}, nil
}

// NewFromTemplate menerima pola satu per baris dalam satu string.
func NewFromTemplate(template string) (*Parser, error) {
	return New(strings.Split(template, "\n"))
}

// ParseAmount mengekstrak nominal (Rupiah bulat) dari teks notifikasi.
func (p *Parser) ParseAmount(rawText string) (int64, error) {
	for _, re := range p.res {
		m := re.FindStringSubmatch(rawText)
		if len(m) < 2 {
			continue
		}
		if n, ok := ToRupiah(m[1]); ok {
			return n, nil
		}
	}
	return 0, ErrNoMatch
}

// ToRupiah mengubah potongan nominal menjadi rupiah bulat.
//
// "1.426" -> 1426, "1.250.000" -> 1250000, "1.426,00" -> 1426.
//
// Dulu seluruh "." dan "," dibuang tanpa pandang bulu, sehingga "Rp1.426,00" (format baku
// Indonesia: titik = ribuan, koma = desimal) terbaca 142600 — seratus kali lipat. Nominal sen itu
// tidak akan pernah cocok dengan tagihan mana pun, jadi pembayaran sah ditolak selamanya tanpa
// error apa pun. Aturan yang sama dipakai aplikasi Android (Parse.kt) dan port Cloudflare.
//
// Koma hanya pemisah desimal kalau di belakangnya ada 1-2 digit (bagian sen); 3 digit berarti
// pemisah ribuan gaya Inggris. Titik selalu pemisah ribuan.
func ToRupiah(raw string) (int64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	integer := s
	if i := strings.LastIndex(s, ","); i >= 0 && isSen(s[i+1:]) {
		integer = s[:i]
	}
	digits := strings.NewReplacer(".", "", ",", "", " ", "").Replace(integer)
	n, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

// isSen melaporkan apakah s adalah 1-2 digit bagian sen (bukan pemisah ribuan).
func isSen(s string) bool {
	if len(s) < 1 || len(s) > 2 {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
