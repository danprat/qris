import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { all, allPatterns, byPackage, catalogPatterns, patternsForPackage } from '../../src/catalog';
import { compilePattern, compilePatterns, findAmount, findTransactionId, parseAmount, pickUniqueCode, toRupiah, ErrExhausted, ErrNoMatch, ErrNoPattern, ErrRange } from '../../src/notif';

describe('catalog', () => {
  it('salinan gateways.json identik dengan sumber kebenaran di repo Go', () => {
    const source = fileURLToPath(new URL('../../../catalog/gateways.json', import.meta.url));
    const bundled = fileURLToPath(new URL('../../src/gateways.json', import.meta.url));
    const a = JSON.parse(readFileSync(source, 'utf8'));
    const b = JSON.parse(readFileSync(bundled, 'utf8'));
    expect(b).toEqual(a);
  });

  it('tiap gateway punya key/packages/patterns dan pola valid dengan tepat satu capture group', () => {
    const keys = new Set<string>();
    const pkgs = new Set<string>();
    for (const g of all) {
      expect(g.key).toBeTruthy();
      expect(keys.has(g.key)).toBe(false);
      keys.add(g.key);
      expect(g.packages.length).toBeGreaterThan(0);
      expect(g.patterns.length).toBeGreaterThan(0);
      for (const pkg of g.packages) {
        expect(pkgs.has(pkg)).toBe(false);
        pkgs.add(pkg);
      }
      for (const pat of g.patterns) {
        const re = compilePattern(pat);
        expect(re, `pola tidak valid: ${pat}`).not.toBeNull();
        expect(re!.source.match(/\((?!\?)/g)?.length ?? 0, `harus tepat 1 capture group: ${pat}`).toBe(1);
      }
    }
  });

  it('byPackage menemukan gateway dan menolak paket asing', () => {
    expect(byPackage('id.dana')?.key).toBe('dana');
    expect(byPackage('com.contoh.tidakada')).toBeUndefined();
  });
});

describe('notif', () => {
  it('menerjemahkan flag inline (?i) yang dipakai katalog', () => {
    const re = compilePattern('(?i)Rp\\s?([0-9.,]+)\\s*diterima')!;
    expect(re.flags).toContain('i');
    expect(re.exec('rp50.137 diterima')?.[1]).toBe('50.137');
  });

  it('mengekstrak nominal dari teks DANA', () => {
    const patterns = catalogPatterns();
    expect(parseAmount(patterns, 'Rp50.137 diterima DANA Bisnis.')).toBe(50137);
    expect(parseAmount(patterns, 'Rp1.250.000 diterima dari pelanggan')).toBe(1250000);
  });

  it('mengekstrak tx_id Mitra Bukalapak dan menolak package lain', () => {
    expect(findTransactionId('com.bukalapak.mitra', 'Pembayaran transaksi INV-GR-00063VTZ9 sebesar Rp1.896')).toBe('INV-GR-00063VTZ9');
    expect(findTransactionId('com.bukalapak.mitra', 'pembayaran inv-gr-abc123 sebesar Rp1.000')).toBe('INV-GR-ABC123');
    expect(findTransactionId('id.dana', 'Pembayaran transaksi INV-GR-00063VTZ9 sebesar Rp1.896')).toBeNull();
  });

  it('tx_id mempertahankan tanda hubung di tengah dan tidak menyerap yang di akhir', () => {
    // Regresi: pola karakter-kelas memotong INV-GR-0006-3VTZ9 menjadi INV-GR-0006, sehingga
    // dua transaksi berbeda bisa menyusut jadi satu tx_id dan yang kedua hilang dari D1.
    expect(findTransactionId('com.bukalapak.mitra', 'transaksi INV-GR-0006-3VTZ9 sebesar Rp1.000')).toBe('INV-GR-0006-3VTZ9');
    expect(findTransactionId('com.bukalapak.mitra', 'transaksi INV-GR-00063VTZ9- sebesar Rp1.000')).toBe('INV-GR-00063VTZ9');
  });

  it('memperlakukan koma sebagai desimal hanya bila diikuti 1-2 digit', () => {
    // Regresi: dulu seluruh titik dan koma dibuang, sehingga Rp1.426,00 terbaca 142600 —
    // seratus kali lipat, dan pembayaran sah tidak akan pernah cocok dengan tagihan mana pun.
    expect(toRupiah('1.426,00')).toBe(1426);
    expect(toRupiah('1.426,5')).toBe(1426);
    expect(toRupiah('1.426')).toBe(1426);
    expect(toRupiah('1,426')).toBe(1426); // koma ribuan gaya Inggris
    expect(toRupiah('1.250.000')).toBe(1250000);
    expect(toRupiah('0')).toBeNull();
    expect(toRupiah('')).toBeNull();
  });

  it('pola Mitra Bukalapak membaca nominal transaksi dan mengabaikan promo', () => {
    const mitra = patternsForPackage('com.bukalapak.mitra')!;
    expect(mitra.gateway.key).toBe('mitra-bukalapak');
    expect(findAmount(mitra.patterns, 'Pembayaran transaksi INV-GR-00061CRKZ sebesar Rp1.426 berhasil diproses.')).toBe(1426);
    expect(findAmount(mitra.patterns, 'Kamu menerima pembayaran sebesar Rp10.000 dari pembeli')).toBe(10000);
    // Promo dari channel mitra_bukalapak_campaign tidak boleh dibaca sebagai pembayaran.
    expect(findAmount(mitra.patterns, 'Liga PDAM masih panas! Kejar poin dan rebut kesempatan raih saldo Rp500.000!')).toBeNull();
  });

  it('pola dipilih per package, bukan gabungan semua gateway', () => {
    // id.dana tidak punya pola `sebesar`, jadi teks bergaya Mitra tidak boleh terbaca oleh DANA.
    const dana = patternsForPackage('id.dana')!;
    expect(findAmount(dana.patterns, 'Pembayaran transaksi INV-1 sebesar Rp1.426 berhasil diproses.')).toBeNull();
    expect(findAmount(dana.patterns, 'Rp50.137 diterima DANA Bisnis.')).toBe(50137);
    // Package di luar katalog: pemanggil memakai gabungan pola (perilaku lama).
    expect(patternsForPackage('com.contoh.tidakada')).toBeNull();
    expect(findAmount(allPatterns(), 'sebesar Rp1.426')).toBe(1426);
  });

  /**
   * Fixture teks notifikasi NYATA (lihat `test/fixtures/notifikasi-nyata.json`). Tujuannya bukan
   * menguji regex secara abstrak, tapi menjaga agar teks yang benar-benar pernah masuk ke D1 tetap
   * terbaca — dan tetap TIDAK terbaca kalau itu promo. Kasus `mitra-1688-lunas` adalah pembayaran
   * sungguhan yang melunasi charge #4.
   *
   * Salinan fixture yang sama dipakai uji Android (`app/src/test/resources/notifikasi-nyata.json`),
   * supaya parser APK dan Worker tidak menyimpang satu sama lain.
   */
  describe('notifikasi nyata', () => {
    interface Case {
      id: string;
      package_name: string;
      gateway: string | null;
      title: string;
      text: string;
      amount: number | null;
      note: string;
    }

    const cases: Case[] = JSON.parse(
      readFileSync(fileURLToPath(new URL('../fixtures/notifikasi-nyata.json', import.meta.url)), 'utf8'),
    );

    it('fixture tidak kosong dan tiap kasus punya catatan asal-usulnya', () => {
      expect(cases.length).toBeGreaterThanOrEqual(5);
      for (const c of cases) expect(c.note, `${c.id}: note wajib`).toBeTruthy();
    });

    for (const c of cases) {
      it(`${c.id} -> ${c.amount === null ? 'tidak terbaca' : c.amount}`, () => {
        const own = patternsForPackage(c.package_name);
        expect(own?.gateway.key ?? null, `${c.id}: gateway pemilik package`).toBe(c.gateway);
        const patterns = own ? own.patterns : allPatterns();
        const amount = findAmount(patterns, `${c.title} ${c.text}`);
        expect(amount, `${c.id}: ${c.note}`).toBe(c.amount);
      });
    }

    it('promo Mitra tidak pernah menghasilkan nominal, walau digabung semua pola', () => {
      // Jaring pengaman lapis kedua: kalau suatu saat `package_name` hilang/berubah sehingga
      // fallback gabungan terpakai, teks promo ini tetap tidak boleh jadi pembayaran.
      const promo = cases.find((c) => c.id === 'mitra-promo-campaign')!;
      expect(findAmount(allPatterns(), `${promo.title} ${promo.text}`)).toBeNull();
    });
  });

  it('menolak teks promo tanpa nominal', () => {
    expect(() => parseAmount(catalogPatterns(), 'Diskon 50% hari ini, buruan!')).toThrow(ErrNoMatch);
  });

  it('compilePatterns gagal bila tidak ada pola valid', () => {
    expect(() => compilePatterns([])).toThrow(ErrNoPattern);
    expect(() => compilePatterns(['(', ''])).toThrow(ErrNoPattern);
    expect(compilePatterns(['(', '([0-9]+)'])).toHaveLength(1);
  });

  it('pickUniqueCode memilih kode yang belum terpakai dalam rentang', () => {
    const taken = [50137, 50138, 50139];
    for (let i = 0; i < 50; i++) {
      const code = pickUniqueCode(50137, 0, 5, taken);
      expect([3, 4, 5]).toContain(code);
    }
    expect(pickUniqueCode(50000, 7, 7, [])).toBe(7); // nominal manual
  });

  it('pickUniqueCode melaporkan rentang tidak valid dan rentang habis', () => {
    expect(() => pickUniqueCode(1000, 5, 1, [])).toThrow(ErrRange);
    expect(() => pickUniqueCode(1000, 1, 3, [1001, 1002, 1003])).toThrow(ErrExhausted);
  });

  it('pickUniqueCode memakai tiered random: normal di 1..99 lalu melebar saat padat', () => {
    const base = 50000;
    // Kondisi normal (0–5 pending): selalu pilih acak di tier kecil 1..99.
    const lowTaken = [base + 1, base + 2, base + 50];
    const seen = new Set<number>();
    for (let i = 0; i < 100; i++) {
      const code = pickUniqueCode(base, 1, 999, lowTaken);
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(99);
      expect(lowTaken).not.toContain(base + code);
      seen.add(code);
    }
    expect(seen.size).toBeGreaterThan(10); // benar-benar acak, bukan berurutan

    // Tier 1 (1..99) terisi >= 70% (70 kode terpakai, sisa 29 < 30): melebar ke 1..299.
    const tier1Crowded = Array.from({ length: 70 }, (_, i) => base + i + 1);
    let sawTier2 = false;
    for (let i = 0; i < 100; i++) {
      const code = pickUniqueCode(base, 1, 999, tier1Crowded);
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(299);
      if (code >= 100) sawTier2 = true;
    }
    expect(sawTier2).toBe(true);

    // Tier 1+2 (1..299) terisi >= 70% (210 kode terpakai, sisa 89 < 90): melebar ke 1..999.
    const tier2Crowded = Array.from({ length: 210 }, (_, i) => base + i + 1);
    let sawTier3 = false;
    for (let i = 0; i < 100; i++) {
      const code = pickUniqueCode(base, 1, 999, tier2Crowded);
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(999);
      if (code >= 300) sawTier3 = true;
    }
    expect(sawTier3).toBe(true);

    // Rentang khusus di atas 99 tetap dihormati.
    for (let i = 0; i < 30; i++) {
      const code = pickUniqueCode(base, 500, 600, []);
      expect(code).toBeGreaterThanOrEqual(500);
      expect(code).toBeLessThanOrEqual(600);
    }
  });
});
