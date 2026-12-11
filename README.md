# auto-working

OpenCode V2 için harness seviyesinde sürekli iyileştirme plugin'i. `/goal`'den farkı:
goal tek hedefi bitirir; auto-working çoklu **yön direktiflerini** ("5 kat hızlansın,
dizini düzenle, kaliteyi artır") ölçülebilir iyileştirme turlarına çevirir, hiç bitmez —
milestone raporları çıkarır, başarısız yaklaşımları öğrenir, kullanıcı durdurana kadar sürer.

## Kurulum (global)

`~/.config/opencode/opencode.jsonc` içine ekle:

```jsonc
{
  "plugins": [
    {
      "package": "/Users/furkancakir/Desktop/FurkanPRS/Kodlar/Projeler/test/auto-working-plugin",
      "options": {
        "verifyCommands": null,
        "maxFixAttempts": 3,
        "maxChildAttempts": 9
      }
    }
  ]
}
```

Eski V1/Linux kurulumlarda `"plugins"` (çoğul) yerine deprecated `"plugin"` (tekil)
alanına aynı mutlak yolu string olarak eklemek de çalışır (options'sız, varsayılanlarla).

Config değişikliği canlı reload edilir; restart gerekmez (`/reload` zorla yeniler).

npm paketi yayınlandıktan sonra aynı plugin tek satırla da kurulabilir:
`"plugins": ["auto-working-plugin"]`

## Kullanım

```
/auto 5 kat hızlansın, dizini düzenle, kaliteyi artır
```

AI'ın kendisinin başlatması da mümkün — ama yalnızca senin açık isteğinle:
sohbette "bu konu için kendine auto oluştur" dediğinde model `auto_working_start`
aracını çağırır. Sunucu tarafında son mesajında açık bir başlatma isteği yoksa
çağrı reddedilir; plan yine de onayından geçer.

- Plan çıkarılır, tek form/mesaj onayı istenir (`onay` / `iptal`).
- Sonrası tur tur: aday seç → worker uygular → doğrulama komutları + ölçüm →
  reviewer child → geçerse checkpoint commit, kötüleşirse düzelt→geri al→sıradaki.
- `/auto status` durum, `/auto stop` durdurma, `/auto resume` devam,
  `/auto add <yeni yön>` çalışırken direktif ekleme (steer).
- Durum normal sohbette de görünür: `/goal`'daki gibi session'a kalıcı bir
  `auto-working` durum kartı (instructions entry) bırakılır; her turda güncellenir.
- **Her sohbetin kendi auto'su vardır:** Mission state'i session bazlıdır; bir
  sohbette başlatılan mission diğer sohbetlerde görünmez. Aynı projedeki iki
  mission'ın turları çakışmayı önlemek için sıra ile koşar.
- `/autopanel` komutu mission durumunu sohbete yazar (Desktop ve TUI).
- **Çalışma şekli:** Planner ve worker, görevin ait olduğu sohbetin içinde
  çalışır — her şeyi normal sohbette görür, araya girip yönlendirebilir veya
  durdurabilirsin. Reviewer bağımsız kalması için ayrı child session'dadır;
  sonucu sohbete yazılır.
- **Desktop:** Yan panel yoktur; yönetim sohbettendir. Input alanının üstündeki
  ilerleme bildirimi (composer pill) durumu ve **Onayla / Reddet / Durdur /
  Devam et** aksiyonlarını gösterir; onay formu Desktop'ta render edilmese bile
  pill butonları ve sohbete düz `onay` yazmak çalışır. TUI'da yalnızca alt
  çubukta tek satırlık durum özeti kalır.

## Güvenlik modeli

- Serbest: kod düzenleme, test/lint/build, git commit.
- Yasak (permission hook, deterministik): `git push`, deploy, `rm -rf`, `sudo`,
  gizli dosya (`.env`, key/pem) erişimi.
- Her aday temiz çalışma ağacıyla başlar; başarısız aday başlangıç SHA'sına geri alınır.
- Plugin `/auto` basılmadan hiçbir session'da kendiliğinden çalışmaz.

## Kalıcılık

- Durum: plugin storage + yedek olarak `<repo>/.auto-working/state.json` (`.git/info/exclude` ile yerelde dışlanır, ağaç kirlenmez).
- İnsan-okur aynası: `<repo>/AUTO_MISSION.md`.
- Servis restartı ve plugin **reload**'unda aktif mission kendiliğinden kaldığı
  yerden sürer: çalışan aday verify aşamasından devam eder, onay formu tazelenir.
  Durdurulmuş (`stopped`) ve nedeni olan blocked mission'lar (kirli ağaç vb.)
  kendiliğinden başlamaz.

## Bilinen sınırlar (MVP)

- Worker'lar aynı dizinde **sıralı** çalışır (worktree/paralel yok).
- Onay ekranı host'un form API'siyle açılır. Form API'si olmayan eski host'larda
  synthetic mesaj + oturumda `onay` cevabı polling'ine düşülür.
- Git olmayan repoda commit/geri alma atlanır.
- Ölçüm komutu: stdout'taki son sayı metrik değeri sayılır.

## Geliştirme

```sh
npm test          # node --test (saf mantık birim testleri)
npm run typecheck # tsc --noEmit (@opencode/plugin 2.3.0 tiplerine pinli)
```

Mimari: `src/index.ts` server state machine + orkestrasyon, `src/core.ts` saf mantık,
`src/exec.ts` git/shell yardımcıları, `src/render.ts` AUTO_MISSION.md üretimi,
`src/rpc.ts` server↔TUI sözleşmesi, `src/tui.tsx` panel/footer.
