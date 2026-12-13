-- Nominal tagihan pending tidak boleh kembar per merchant.
--
-- Alokasi kode unik adalah SELECT (nominal terpakai) lalu INSERT. Dua request bersamaan bisa
-- memilih kode yang sama dan menghasilkan dua tagihan bernominal identik — notifikasi pembayaran
-- kemudian tidak bisa dipetakan ke satu tagihan. Index parsial ini membuat INSERT kedua gagal,
-- sehingga Worker bisa mencoba kode lain (retry) alih-alih menyimpan data yang ambigu.
CREATE UNIQUE INDEX IF NOT EXISTS charge_pending_amount_unique
  ON charge (merchant_id, amount)
  WHERE status = 'pending';
