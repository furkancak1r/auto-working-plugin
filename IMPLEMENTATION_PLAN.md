# auto-working — Implementation Plan

Durum: tamamlandı (2026-12-10 canlı smoke dahil). Kaynak spec: bu oturumda onaylanan Spec v3 (goal farkları dahil).

Checkpoint notları:
- Canlı smoke (servis 2.5.1, izole git repo): `/auto` → planner 6 aday → form onayı → 4 aday worker+verify+review döngüsünden geçip checkpoint commit'lendi → `/auto stop` doğrulandı.
- Form yolu canlı servisde çalışıyor; eski host fallback'i synthetic+polling olarak korundu.
- TUI panel: tip kontrolü + RPC canlı doğrulandı; slot render'ı bu ortamda görsel olarak doğrulanamadı.
- Desktop GUI part'ı eklendi (`src/gui.cjs`): yan panel sekmesi, `session.panel` menü girişi, `/autopanel` komutu, alt durum şeridi, Onayla/Reddet/Durdur/Devam et butonları (sohbet `onay` kanalıyla aynı yolu kullanır). Servis plugin listesinde `gui: true` görüldü.
- Reload-resume: plugin reload'unda temiz kapanış işaretiyle loop otomatik sürer; çalışan aday worker turunu atlayıp verify'den devam eder. Sert restartta eski davranış (blocked + `/auto resume`) korunur.
- v0.2.0: per-session mission binding, child retry (9 deneme), commitAll mission-file exclude, form settle, bildirim dedupe + push bildirimi, trend kartı, CI + release.

## Amaç

OpenCode V2'de global, harness seviyesinde sürekli iyileştirme plugin'i:
kullanıcı çoklu yön direktifi verir ("5 kat hızlansın, dizini düzenle, kaliteyi artır"),
plugin kendi adaylarını tarayıp puanlar, tur tur uygular, ölçer, gerekirse geri alır,
öğrenir ve kullanıcı durdurana kadar sürer. `/goal`'den farkı: birimi yön direktifidir,
bitişi yoktur (milestone raporu + `awaiting_directive`), goal mekanizmasını kullanmaz,
öğrenme hafızası vardır, servis açıkken kullanıcı yokken de çalışır, başarıyı trend panelinde gösterir.

## Değişmezler

- `/auto` basılmadan plugin hiçbir session'da kendiliğinden iş yapmaz.
- Push/deploy/`rm -rf`/sudo/gizli dosya yasağı permission hook'unda deterministik uygulanır.
- Her aday temiz çalışma ağacıyla başlar; geri alma yalnızca adayın kendi değişikliğini kapsar.
- Bir aday ancak doğrulama yeşil + review temiz (+ varsa ölçüm iyileşmiş) ise commit'lenir.
- Başarısız yaklaşım öğrenme hafızasına yazılır ve tekrar denenmez.
- Model: hep varsayılan model. Paralel worker/worktree/V1/npm yayınlama MVP dışı.

## Aşamalar

1. **API doğrulama** — V2 server/TUI/RPC dokümanları + yerel kurulum (opencode v2.3.0) + `@opencode/plugin` tipleri.
2. **İskelet** — `package.json` (exports: `.`, `./tui`, `./rpc`), `src/index.ts` server `Plugin.define`, `src/rpc.ts` sözleşme, `src/tui.tsx` panel.
3. **Server çekirdeği**
   - State machine: `planning → awaiting_approval → running → (blocked) → awaiting_directive | stopped`
   - Komutlar: `/auto`, `/auto stop`, `/auto status`, `/auto resume`, `/auto add`
   - Storage: mission, direktifler, aday kuyruğu, tur günlüğü, ölçüm serileri, öğrenme hafızası, aday SHA'ları
   - `AUTO_MISSION.md` insan-okur kopya (repo kökünde, mission başına üretilir)
   - Permission `evaluate` hook'u; agent kayıtları `auto-worker`, `auto-reviewer` (read-only)
   - Orkestrasyon: ana session plan + form onayı; sıralı worker/reviewer child session'lar (`session.create/prompt/wait`), doğrulama komutu tespiti (options > AGENTS.md > otomatik), ölçüm karşılaştırma, checkpoint commit, başarısızda düzelt→geri al→sıradaki
   - Kuyruk puanlama: etki/çaba/risk + öğrenme hafızası cezası, her tur yeniden
   - Olaylar: session/tool hatalarında aynı-hata koruması; `blocked`'da form
4. **TUI** — `session.panel` slotu + `home.footer.status` özeti; RPC `getSnapshot` + `stateChanged` event'i; trend tablosu, direktif ilerlemesi, kuyruk, son turlar, öğrenme özeti.
5. **Testler** — saf mantık birim testleri (state machine, puanlama, izin politikası, ölçüm karşılaştırma, geri alma kararı, öğrenme cezası), mock ctx ile loop testi.
6. **Kurulum + canlı smoke** — global `opencode.json`'a `{package, options}` kaydı (mutlak yol), `opencode service` reload, küçük örnek repoda `/auto` smoke.

## Kabul kriterleri

1. `/auto "5 kat hızlansın, kalite artsın"` → tek form onayı → ölçümlü turlar; trend paneli sayıları biriktirir.
2. Hız milestone'una ulaşılınca rapor; tüm direktifler kapanınca `awaiting_directive`, `complete` yok.
3. Kötüleştiren aday düzeltilir veya geri alınır; aynı yaklaşım hafıza nedeniyle tekrar denenmez.
4. `/auto add` çalışma sürerken yeni yönü sıradaki turlara ekler, mevcut turu bölmez.
5. Servis restart sonrası resume sorulur; kuyruk/trend/hafıza sürer.
6. İzin: push/deploy/rm/sudo/secret deny; edit/test/commit allow.
7. `/auto` basılmadan hiçbir şey olmaz.

## Kontroller

- `npm test` (node:test, birim + loop)
- `npm run typecheck` (tsc, varsa) / `node --check` eşdeğeri
- Canlı smoke: örnek repoda `/auto stop` → `/auto status` komutlarının çalıştığı, panelin göründüğü doğrulanır.

## Riskler

- Session/form/RPC tiplerinin dokümana göre sapması → tipler `npm @opencode/plugin` ile sabitlenir, belirsizler smoke ile doğrulanır.
- Sonsuz tur maliyeti → aynı-hata koruması + başarısız aday işaretleme; kullanıcı `/auto stop`.
- Ölçüm gürültüsü → aynı ölçüm tekrarı/medyan kuralı.
- Geri alma kapsamı → temiz ağaç şartı + aday başlangıç SHA'sı.
