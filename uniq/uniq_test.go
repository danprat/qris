package uniq

import (
	"errors"
	"testing"
)

func TestPickTieredRandom(t *testing.T) {
	const base int64 = 50000

	// Kondisi normal: selalu di tier kecil 1..99.
	lowTaken := []int64{base + 1, base + 2, base + 50}
	seen := map[int]bool{}
	for range 100 {
		code, err := Pick(base, 1, 999, lowTaken)
		if err != nil {
			t.Fatalf("Pick gagal: %v", err)
		}
		if code < 1 || code > 99 {
			t.Fatalf("harus di tier 1..99, dapat %d", code)
		}
		if code == 1 || code == 2 || code == 50 {
			t.Fatalf("kode terpakai terpilih lagi: %d", code)
		}
		seen[code] = true
	}
	if len(seen) <= 10 {
		t.Fatalf("distribusi terlalu sempit: %d nilai unik", len(seen))
	}

	// Tier 1 terisi >= 70% (70 kode terpakai, sisa 29 < 30): melebar ke 1..299.
	tier1Crowded := make([]int64, 70)
	for i := range tier1Crowded {
		tier1Crowded[i] = base + int64(i+1)
	}
	sawTier2 := false
	for range 100 {
		code, err := Pick(base, 1, 999, tier1Crowded)
		if err != nil {
			t.Fatalf("Pick tier2 gagal: %v", err)
		}
		if code < 1 || code > 299 {
			t.Fatalf("harus di tier 1..299, dapat %d", code)
		}
		if code >= 100 {
			sawTier2 = true
		}
	}
	if !sawTier2 {
		t.Fatalf("diharapkan melebar ke tier 100..299")
	}

	// Tier 1+2 terisi >= 70% (210 terpakai, sisa 89 < 90): melebar ke 1..999.
	tier2Crowded := make([]int64, 210)
	for i := range tier2Crowded {
		tier2Crowded[i] = base + int64(i+1)
	}
	sawTier3 := false
	for range 100 {
		code, err := Pick(base, 1, 999, tier2Crowded)
		if err != nil {
			t.Fatalf("Pick tier3 gagal: %v", err)
		}
		if code < 1 || code > 999 {
			t.Fatalf("harus di 1..999, dapat %d", code)
		}
		if code >= 300 {
			sawTier3 = true
		}
	}
	if !sawTier3 {
		t.Fatalf("diharapkan melebar ke tier 300..999")
	}

	// Manual & error cases.
	if code, err := Pick(base, 7, 7, nil); err != nil || code != 7 {
		t.Fatalf("manual code gagal: %d, %v", code, err)
	}
	if _, err := Pick(base, 5, 1, nil); !errors.Is(err, ErrRange) {
		t.Fatalf("diharapkan ErrRange, dapat %v", err)
	}
	if _, err := Pick(base, 1, 2, []int64{base + 1, base + 2}); !errors.Is(err, ErrExhausted) {
		t.Fatalf("diharapkan ErrExhausted, dapat %v", err)
	}
}
