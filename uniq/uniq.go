// Package uniq memilih kode unik yang ditempelkan ke nominal transaksi, supaya
// dua pembayaran bernominal sama bisa dibedakan dari teks notifikasi.
package uniq

import (
	"errors"
	"math/rand/v2"
)

var (
	ErrRange     = errors.New("rentang kode unik tidak valid")
	ErrExhausted = errors.New("semua kode unik pada rentang ini sedang dipakai")
)

var uniqueTiers = [...]int{99, 299, 999}

// Pick memilih kode dari [min,max] yang belum menghasilkan nominal terpakai;
// taken = nominal final (base + kode) yang masih pending. Nominal manual =
// min == max.
//
// Memakai tiered random (1..99 -> 1..299 -> 1..999 -> max): kondisi normal
// selalu diacak pada tier kecil agar nominal tambahan tidak memberatkan pembeli,
// dan otomatis melebar bila ruang kosong tier saat ini < 30% (atau < 10 slot).
func Pick(base int64, min, max int, taken []int64) (int, error) {
	if min < 0 || max < min {
		return 0, ErrRange
	}
	used := make(map[int64]bool, len(taken))
	for _, a := range taken {
		used[a] = true
	}

	caps := make([]int, 0, len(uniqueTiers)+1)
	for _, t := range uniqueTiers {
		if t >= min && t < max {
			caps = append(caps, t)
		}
	}
	caps = append(caps, max)

	var free []int
	cursor := min
	for _, limit := range caps {
		for ; cursor <= limit; cursor++ {
			if !used[base+int64(cursor)] {
				free = append(free, cursor)
			}
		}
		if limit == max {
			if len(free) == 0 {
				return 0, ErrExhausted
			}
			return free[rand.IntN(len(free))], nil
		}
		span := limit - min + 1
		// ceil(span * 0.3) dengan integer arithmetic
		minFree := (span*3 + 9) / 10
		if minFree < 10 {
			minFree = 10
		}
		if len(free) >= minFree {
			return free[rand.IntN(len(free))], nil
		}
	}
	return 0, ErrExhausted
}
