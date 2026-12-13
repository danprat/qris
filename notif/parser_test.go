package notif

import "testing"

// Teks uji diambil dari notifikasi Mitra Bukalapak dan DANA Bisnis sungguhan. Fixture yang sama
// dipakai uji Worker Cloudflare (cloudflare/test/fixtures/notifikasi-nyata.json) dan uji APK,
// supaya ketiga parser tidak berbeda pendapat soal teks yang sama.
func TestParseAmountNyata(t *testing.T) {
	polaMitra := []string{
		`(?i)sebesar\s+(?:IDR|Rp\.?)\s?([0-9.,]+)`,
		`(?i)(?:menerima|diterima)\s+pembayaran\s+(?:sebesar\s+)?(?:IDR|Rp\.?)\s?([0-9.,]+)`,
		`(?i)pembayaran\s+(?:QRIS\s+)?(?:masuk|diterima)\s+(?:sebesar\s+)?(?:IDR|Rp\.?)\s?([0-9.,]+)`,
	}
	pMitra, err := New(polaMitra)
	if err != nil {
		t.Fatal(err)
	}
	pDana, err := New([]string{`(?i)Rp\s?([0-9.,]+)\s*diterima`})
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		p      *Parser
		text   string
		want   int64
		expect bool // true = nominal harus terbaca
	}{
		{
			name: "mitra pembayaran nyata 1688 (melunasi tagihan #4)",
			p:    pMitra,
			text: "Pelanggan berhasil bayar pakai kode QR! Pembayaran transaksi INV-GR-00061N1U0 sebesar Rp1.688 berhasil diproses.",
			want: 1688, expect: true,
		},
		{name: "mitra satu digit", p: pMitra, text: "Pembayaran transaksi INV-GR-00061CRKZ sebesar Rp1 berhasil diproses.", want: 1, expect: true},
		// Regresi: dulu titik dan koma dibuang tanpa pandang bulu, sehingga ini terbaca 142600.
		{name: "mitra sen", p: pMitra, text: "sebesar Rp1.426,00 berhasil diproses", want: 1426, expect: true},
		{name: "mitra IDR", p: pMitra, text: "Kamu menerima pembayaran sebesar IDR 10.000 dari pembeli", want: 10000, expect: true},
		{name: "mitra Rp titik", p: pMitra, text: "Pembayaran QRIS masuk Rp. 25.000", want: 25000, expect: true},
		// Notifikasi nyata dari channel mitra_bukalapak_campaign — wajib ditolak.
		{name: "promo campaign", p: pMitra, text: "Liga PDAM masih panas! Kejar poin dan rebut kesempatan raih saldo Rp500.000!", want: 0, expect: false},
		{name: "dana", p: pDana, text: "Rp50.137 diterima DANA Bisnis.", want: 50137, expect: true},
		{name: "dana nominal besar", p: pDana, text: "Rp1.250.000 diterima dari pelanggan", want: 1250000, expect: true},
		// Pola DANA menjangkar pada kata "diterima" SETELAH nominal.
		{name: "dana tanpa kata diterima", p: pDana, text: "Kamu menerima Rp1.234 dari Budi", want: 0, expect: false},
	} {
		got, err := tc.p.ParseAmount(tc.text)
		if !tc.expect {
			if err != ErrNoMatch {
				t.Errorf("%s: mau ErrNoMatch, dapat %d, %v", tc.name, got, err)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("%s: ParseAmount = %d, %v — mau %d", tc.name, got, err, tc.want)
		}
	}
}

func TestToRupiah(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want int64
		ok   bool
	}{
		{"1.426,00", 1426, true},
		{"1.426,5", 1426, true},
		{"1.426", 1426, true},
		{"1,426", 1426, true}, // koma ribuan gaya Inggris
		{"1.250.000", 1250000, true},
		{"1", 1, true},
		{"0", 0, false},
		{"", 0, false},
		{"abc", 0, false},
	} {
		got, ok := ToRupiah(tc.in)
		if ok != tc.ok || (tc.ok && got != tc.want) {
			t.Errorf("ToRupiah(%q) = %d, %v — mau %d, %v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}
