# auto-working plugin — çalışma kuralları

- Doğrulama: `npm test` ve `npm run typecheck` (ikisi de geçmeli). Tipler `@opencode/plugin@2.3.0`'a pinli; host sürümü değişmedikçe yükseltme.
- Değişmezler: `/auto` olmadan plugin iş yapmaz; push/deploy/`rm -rf`/sudo/secret asla otonom değil; aday yalnızca temiz ağaçla başlar; başarısız yaklaşım öğrenme hafızasına yazılıp tekrar denenmez.
- Mimari: saf mantık `src/core.ts` (test edilebilir, plugin-importsuz), orkestrasyon `src/index.ts`. Yeni davranış önce core'a saf fonksiyon + test olarak girer.
- İç importlar `.ts` uzantılıdır (Node test + Bun host uyumu için); `.js` uzantısına çevirme.
