// Katalog gateway. Sumber kebenaran tunggal tetap catalog/gateways.json di repo Go;
// berkas gateways.json di folder ini adalah salinan yang dibundel Worker, dan
// test/unit/notif.test.ts gagal kalau keduanya berbeda.

import gateways from './gateways.json';
import { compilePatterns } from './notif';

export interface Gateway {
  key: string;
  label: string;
  packages: string[];
  verified: boolean;
  patterns: string[];
}

export const all = gateways as Gateway[];

/** Pola SEMUA gateway digabung, dicoba berurutan — sama seperti catalog.Parser(). */
export function catalogPatterns(): RegExp[] {
  const patterns: string[] = [];
  for (const g of all) patterns.push(...g.patterns);
  return compilePatterns(patterns);
}

export function byPackage(pkg: string): Gateway | undefined {
  return all.find((g) => g.packages.includes(pkg));
}

// Dikompilasi sekali per isolate: tiap notifikasi masuk butuh polanya, dan katalog tetap.
const compiledByKey = new Map<string, RegExp[]>(all.map((g) => [g.key, compilePatterns(g.patterns)]));
const compiledAll = compilePatterns(all.flatMap((g) => g.patterns));

/**
 * Pola milik package pengirim saja, plus gateway-nya untuk dicantumkan di jawaban.
 *
 * Dulu `handleNotification` selalu memakai gabungan pola SEMUA gateway tanpa melihat
 * `package_name`. Akibatnya notifikasi Mitra Bukalapak bisa "terbaca" oleh pola longgar milik
 * gateway lain — nominal dari teks promo pun lolos — dan sebaliknya, pola sebuah gateway tidak
 * bisa diperketat tanpa ikut mengubah perilaku gateway lain. Sekarang pola dicari per package;
 * `null` berarti package belum ada di katalog (pemanggil yang memutuskan fallback-nya).
 */
export function patternsForPackage(pkg: string): { gateway: Gateway; patterns: RegExp[] } | null {
  const gateway = byPackage(pkg);
  if (!gateway) return null;
  const patterns = compiledByKey.get(gateway.key);
  return patterns ? { gateway, patterns } : null;
}

/** Gabungan pola semua gateway (perilaku lama) — dipakai hanya untuk package di luar katalog. */
export function allPatterns(): RegExp[] {
  return compiledAll;
}
