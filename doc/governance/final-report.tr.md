# AI-native yönetişim (governance): son uygulama raporu

Tarih: 2026-12-05. Depo: bu Paperclip fork'u, dal `main`. Spesifikasyon: `AI_NATIVE_GOVERNANCE_SPEC.md` (bölüm 7, 10, 12.3, 14–16). İngilizce sürüm: [final-report.md](final-report.md). İki rapor aynı durumu anlatır; ayrıntılı kanıtlar [progress.md](progress.md) dosyasındadır.

Kısa özet: Yönetişim şirket bazında isteğe bağlıdır (opt-in). Kapalıyken (`mode: disabled`) Paperclip'in kendi (native) davranışı hiç değişmez. Açıkken ayrıcalıklı her değişikliği yalnızca şirket sahibi (owner) yapabilir; ajanlar sadece öneri verebilir. Kurallar deterministiktir, her şey şirket içinde kalır ve gerçek veriye dayanır.

## 1. Commit'ler

Upstream birleştirmesi `7b5e5df1a` sonrasında `main` üzerindeki yönetişim commit'leri (`git log --oneline 7b5e5df1a..HEAD`):

| Commit | Özet |
| --- | --- |
| `755280811` | test(governance): establish native integration and recovery baseline (Faz 0) |
| `d7cf491c5` | feat(governance): define company policy and recovery contracts |
| `cfdde1838` | feat(governance): add owner policy and native recovery controls (Faz 1) |
| `bf71ff29b` | feat(governance): define proposal and bounded recovery contracts |
| `991733b3a` | feat(governance): complete provider recovery policy and approval MVP (Faz 1 MVP) |
| `b307cf601` | feat(governance): define objective planning contracts |
| `293ec7f49` | feat(governance): add objective planning, capability registry, owner summary and starter routines (Faz 2) |
| `df4777051` | feat(governance): govern routine changes and safe task transfer (Faz 3A) |
| `d3470dcb7` | feat(governance): add reversible soft retirement and coverage reporting (Faz 3B) |
| `095cd4869` | feat(governance): add performance registry, controlled experiments and verified lessons (Faz 4) |
| `4836e45f2` | feat(governance): add governed model, skill and hire changes with organizational history (Faz 5 ve son artım) |
| `932fc9a89` | docs(governance): record final phase commit in report and progress |

**Bu turdaki değişiklikler (henüz commit edilmedi).** Aşağıdakiler şu an yalnızca çalışma ağacında (working tree) duruyor ve bu çalışmadan sonra commit edilecek:

- **F1** – Politika değişikliği için kuru çalıştırma önizlemesi (dry-run preview).
- **F2** – Aranabilir ve filtrelenebilir denetim kaydı (audit log).
- **F3** – Sahip bildirimleri (owner notifications), migration `0522` ile.
- **F4** – Faz 2–5 arayüz bölümlerinin tarayıcıda duman testi (browser smoke).
- **F5** – Bu rapor ve İngilizce raporun güncellenmesi.

## 2. Değişen yollar (özet)

`7b5e5df1a`'ya göre, çalışma ağacı dahil: izlenen (tracked) 122 dosya değişti (+20.493 / −46 satır; bu sayı sahibin aşağıda anılan iki provider-failure dosyasını da içerir). Buna ek olarak bu turda 13 yeni, henüz izlenmeyen dosya var: `policy-preview.ts`, `notifications.ts`, `governance_notifications.ts`, migration `0522` ve snapshot'ı, üç sunucu test dosyası, `GovernancePolicyEditor.tsx`, üç arayüz testi ve bu rapor (`final-report.tr.md`). Yalnızca bu turda `HEAD`'e göre izlenen 32 dosya değişti (+1.040 / −176).

| Alan | Yollar |
| --- | --- |
| Yönetişim servisleri (fork'a ait) | `server/src/services/governance/*` (policy, policy preview, requests, request kinds, recovery, objectives, capabilities, summary, starter routines, retirement, coverage, run attribution, performance, experiments, lessons, agent changes, hires, prepared, history, recommendations, denials, notifications) |
| Route'lar ve API | `server/src/routes/governance.ts`; kayıt: `server/src/app.ts`, `server/src/index.ts`, `server/src/routes/openapi.ts` |
| Sözleşmeler ve şema | `packages/shared/src/governance.ts`, `index.ts`; `packages/db/src/schema/governance_*.ts`; migration'lar `0515`–`0522` (`0522`, `governance_notifications` tablosunu ekler) |
| Native yamalar | [upstream-patch-map.md](upstream-patch-map.md#consolidated-list-of-native-upstream-files-touched) içinde listelidir: Retry commit sınırı, hedef (objective) bildirimleri, soft retirement için atama kontrolü ve onu çağıranlar, run attribution damgası, işlemsel (transactional) config güncelleme dışa aktarımı, `delivery-work-notifications.ts` içindeki bildirim kuyruğu adı ve `server/src/index.ts` içindeki kaydı |
| Arayüz (UI) | `ui/src/components/Governance*.tsx`, `ui/src/api/governance.ts`, `ui/src/pages/CompanySettings.tsx` |
| Testler | `server/src/__tests__/governance-*.test.ts` (16 dosya), `ui/src/components/Governance*.test.tsx` (3 dosya), genişletilmiş native testler (OpenAPI, cooldown, task retry, review stage, e-posta, Slack, plugin SDK) |
| Dokümanlar | `doc/governance/*` (README, architecture, runbook, ADR'ler, capability matrix, patch map, progress, politika örneği, İngilizce rapor ve bu rapor), `docs/api/governance.md` |

Sahibin kendi `packages/paperclip-runner/src/drivers/acpx/provider-failure.ts` dosyası ve testi de upstream'den farklıdır. Bunlar yönetişimin parçası değildir ve bu çalışmada dokunulmamıştır.

## 3. Gerçekten çalıştırılan testler

Tüm sunucu testleri tek kullanımlık gömülü (embedded) PostgreSQL ve sahte (mock) sağlayıcılarla çalışır. Gerçek kota, gerçek müşteri, canlı servis veya `~/paperclip-live` kullanılmadı. Daha önceki fazların sonuçları [progress.md](progress.md) dosyasındadır.

### 3.1 Son doğrulama (F5, bu rapor yazılırken)

| Komut (aksi belirtilmedikçe `server/` içinde) | Sonuç |
| --- | --- |
| `npx vitest run src/__tests__/governance- src/__tests__/openapi-routes.test.ts src/services/native-runtime/runner-api-reference.test.ts` | Exit 0: **18 dosya, 189 test geçti** (16 yönetişim dosyası, `openapi-routes`, `runner-api-reference`; yaklaşık 179 sn). Kapanışta bilinen `CONNECTION_ENDED` gürültüsü var; test sonucunu etkilemiyor. |
| `npx vitest run src/components/GovernanceHistorySection.test.tsx src/components/GovernancePolicyEditor.test.tsx src/components/GovernanceSummaryNotifications.test.tsx` (`ui/` içinde) | 3 dosya, **9 test geçti**. |
| `pnpm --filter @paperclipai/shared typecheck`, `@paperclipai/server typecheck`, `@paperclipai/ui typecheck` (depo kökü) | Her biri exit 0. |
| DB build | F5'te gerekmedi: şema değişmedi. Şema F3'te değişti; o zaman `pnpm --filter @paperclipai/db generate` ve `build` çalıştırıldı (exit 0). |
| SDK kaynak pin'leri | Pinlenmiş dosyalardan yalnızca `packages/shared/src/governance.ts` (`0659b833…`) ve `index.ts` (`9beaa672…`) bu turda değişti; ikisi de `git hash-object` ile aynı. Doküman dosyaları pinlenmiyor. |
| Dokunulan upstream dosyalarının native testleri | F5'te upstream dosyasına dokunulmadı (yalnızca dokümanlar). |

### 3.2 Bu turdaki artımlar (F1–F4)

Ayrıntılı tablolar progress.md içindedir; burada her artımın son doğrulaması özetlenmiştir.

**F1 – Politika önizlemesi (spec bölüm 14).** `POST …/governance/policy/preview` yalnızca sahip içindir, kaydetme ile aynı yetki kontrolünü yapar, hiçbir şey yazmaz ve denetim satırı bırakmaz. Doğrulama sorunlarını, alan farklarını (diff), mod ve acil durdurma (emergency stop) etkilerini, otomatik uygulama (auto-apply) ve katalog değişikliklerini, korunan ajan değişikliklerini ve kaydetmenin etkileyeceği açık istekleri, deneyleri ve bekleyen yönetilen işe alımları tam olarak döndürür. Önizleme ile kaydetme aynı kodu paylaşır: `governancePolicyReferenceIssues`, `selectStaleGovernanceRequests`, `selectStaleGovernedHires`, `experimentPendingDecision`. Politika editörü yalnızca önizlenen metni, önizlenen revizyonda kaydeder. Policy autonomy modunda `experiment_rollback` önceden yetkilendirilmişse bekleyen bir geri alma `rollback_auto_apply_eligible` olarak raporlanır (otomatik uygulanabilir); sahibi bekleyen karar ise `decision_refiled` olarak ayrı gösterilir. Testler: `governance-policy-preview.integration.test.ts` (5) ve `GovernancePolicyEditor.test.tsx` (3). İnceleme düzeltmelerinden sonra doğrulama seti: **16 dosya, 171 test geçti**.

**F2 – Aranabilir, filtrelenebilir denetim kaydı (spec bölüm 14).** Ayrı bir endpoint açılmadı; var olan `GET …/governance/history` route'u ve servisi isteğe bağlı filtreler kazandı: `actorType` (user, agent, system, plugin), `actorId`, `action`, `entityType`, `entityId`, `agentId`, `outcome` (`applied`, `invalidated`, `denied`) ve `q` (1–100 karakter). `q`, `%`, `_` ve `\` kaçışlı olarak `ILIKE … ESCAPE` içinde bağlı parametre (bound parameter) olarak kullanılır; SQL'e metin eklenmez. Filtreler mevcut cursor sayfalamasından önce SQL'de çalışır; 31 günlük sınır, yalnızca sahip erişimi ve gizleme (redaction) korunur. Yalnızca gizlenmiş veya temizlenmiş veride ya da 300 karakterlik gösterim sınırının ötesindeki metinde eşleşen bir satır sayfa kesilmeden önce atlanır; tarama sayfa dolana kadar sürer. Böylece ne sayfa boyutu ne de `nextCursor` gizli metni ele verir (inceleme düzeltmesi F2). Arayüzde native `ToolbarSearch`, `NativeSelect` ve `Input` ile bir filtre çubuğu var; reddedilen denemeler, ne denendiği ve gerekçesiyle gösterilir. Testler: `governance-history-filters.integration.test.ts` (8) ve `GovernanceHistorySection.test.tsx` (F2'de 3, F4 sonrası 4). Doğrulama seti: **17 dosya, 179 test geçti**.

**F3 – Sahip bildirimleri (spec bölüm 10, 13, 14).** Native "Needs you" akışı kalıcı (persisted) bir yönetişim kaynağı kabul etmiyor (kaynak türleri kapalı ve canlı türetiliyor). Bu yüzden bildirimler yönetişime ait `governance_notifications` tablosunda (migration `0522`) tutulur ve sahip özetinde (owner summary) listelenir; her gönderim için ayrıca native bir `governance.owner_notified` activity satırı yazılır. Altı deterministik koşul vardır: vazgeçilmiş sağlayıcı kurtarması (`provider_recovery_manual`), limitine veya planlayıcısına takılmış hedef planlaması (2 saat, `objective_planning_stalled`), gecikmiş deney tut/geri al kararı (24 saat, `experiment_decision_overdue`), geri çekilmiş yönetilen işe alım (bir kez, `governed_hire_withdrawn`), yönetilen çalışan sapması (`governed_hire_drift`) ve bir isteği bekleten günlük autoApply sınırı (`auto_apply_cap_reached`). Bildirimler şirket, koşul ve konu başına tekilleştirilir; kalıcı 24 saatlik bekleme süresi vardır (tekrarda veya yeniden başlatmada yeniden gönderilmez). Her 15 dakikada bir ve politika kaydından sonra değerlendirilir. Kapalıyken hiçbir şey göndermez; kapatan kayıt açık bildirimleri kapatır. Şirket kapsamlıdır; göreve bağlı bildirimler native okuma yetkisine göre süzülür. Testler: `governance-notifications.integration.test.ts` (10) ve `GovernanceSummaryNotifications.test.tsx` (2). İnceleme düzeltmelerinden sonra doğrulama seti: **18 dosya, 189 test geçti**; `pnpm --filter @paperclipai/db build` exit 0.

**F4 – Faz 2–5 arayüzü tarayıcı duman testi.** Deponun Playwright kütüphanesiyle headless Chromium kullanıldı. Hedef, `tests/e2e/start-e2e-server.ts` ile 3197 portunda başlatılan tek kullanımlık bir local-trusted örnekti: scratchpad içinde `PAPERCLIP_HOME`, yeni bir gömülü PostgreSQL, heartbeat zamanlayıcısı kapalı. Canlı servis (3100) ve `~/paperclip-live` dokunulmadı. Veriler yalnızca public API'lerle girildi (ajan önerileri için tek kullanımlık bir ajan run JWT'si ile). Her yönetişim bölümü gerçek veriyle açıldı; **0 konsol hatası** ve tarayıcı isteklerinde **0 başarısız API yanıtı** görüldü. Tohumlama betiğinin iki çağrısı, tekrar denemeleri başarılı olmadan önce hata verdi: UUID olmayan idempotency anahtarlı bir ders (400) ve CEO'nun raporlama zinciri dışındaki bir ajanın önerdiği korunan ajan emekliliği (404). 14 etkileşim kontrolü geçti. Yönetişim kapalıyken yalnızca mod seçimi, politika editörü ve başlangıç rutinleri göründü ve native ayarlar çalıştı. Düzeltmeler: geçmişte ajan adları ve uygulayan kullanıcı gösteriliyor; iki çoğul ekinde düzeltme yapıldı. Arayüz testleri: 3 dosya, 9 test geçti; UI typecheck exit 0.

### 3.3 Son artımdaki önceki doğrulamalar (commit `4836e45f2`)

- Gösterim testi `governance-demonstration.integration.test.ts`: 1 dosya, 5 test geçti.
- `governance-policy-example.test.ts`: 1 dosya, 2 test geçti.
- İnceleme düzeltmeleri (reddetme denetimi `governance.request_denied`, genişletilmiş senaryo 3, 5A eşzamanlı uygulama testi) sonrası: **16 dosya, 173 test geçti**.
- Faz 5 denetim düzeltmeleri sonrası: **16 dosya, 179 test geçti**. Shared, server ve UI typecheck'leri exit 0.

## 4. Gösterim (spec teslimatı 6)

`server/src/__tests__/governance-demonstration.integration.test.ts`; her senaryo için bir şirket, gerçek servisler ve route'lar:

1. **Hedefin sürekliliği.** Planlayıcının zamanlayıcı heartbeat'i kapalı. Hedefe bağlı native bir görev tamamlanınca kalıcı hedef sahibi bir planlama görevi oluşturur ve native heartbeat `wakeup` girişiyle, `assignment` kaynağıyla uyandırma ister. (Bu senaryoda heartbeat sahtedir; isteği kanıtlar, native teslimi değil. Native uyandırma ve gerçek run senaryo 2'de gösterilir.) Planlayıcı görevi kapatıp takip görevi tamamlanınca, bekleme süresinden sonraki değerlendirme ikinci planlama görevini oluşturur ve uyandırır. Zamanlayıcıyla uyandırma yok, planlayıcının yapılandırması değişmiyor, açık iş varken planlama yapılmıyor.
2. **Sıfırlama sonrası geçici sağlayıcı kurtarması.** Policy autonomy, 30 sn bekleme (grace) ve günlük 1 limit. Sıfırlama zamanı artı bekleme süresinden önce servis yalnızca son tarihi raporlar ve hiçbir şey istemez. Sonrasında native deadline sahibi bir Retry kaydeder ve sahte bir model adaptörü görevi ardıl bir run'da tamamlar (`issue.retry_requested`, sistem aktörü `provider-limit-reset`). Aynı gün ikinci olay `governance_recovery_daily_limit` ile reddedilir.
3. **Reddedilen yetkisiz işlemler.** Sahibin koruduğu bir ajan için model değişikliği reddedilir (409). Koruma kaldırıldıktan sonra öneren ve konu ajan native onaylamada ve uygulamada 403 alır; sahip onaydan önce 409 alır; başka bir şirketin sahibi 403 alır (her şirkete native erişimi olan local-trusted bir Board olduğu için reddi bu şirketin kaydına yazılır). Korunan ajanı emekli etme reddedilir (409). Yönetici ajanın politikayı değiştiren (korumayı kaldıran) `PATCH` isteği reddedilir (403). Başka şirketin ajanının öneri route'unu çağırması native şirket erişimiyle reddedilir (403 "Agent key cannot access another company"). Hiçbir şey değişmez (model, emeklilikler, politika revizyonu ve koruma, istek satırı). Şirkete erişimi olan bir çağıranın her yönetişim reddi bir `governance.request_denied` satırı yazar; native onay route'u retleri ve yabancı ajanın denemesi hiçbir şirkette satır yazmaz.
4. **Onaylanmış, geri alınabilir değişiklik.** Yöneticinin önerdiği `agent_set_model` native olarak onaylanır ve sahip tarafından native ajan güncellemesiyle, yönetişim kaynaklı bir config revizyonuyla uygulanır. Tekrar uygulamak idempotenttir. Kayıtlı önceki revizyona native config geri alma (rollback) eski modeli geri getirir.
5. **Doğrulanmış optimizasyon deneyi.** `experiment_start` onaylanır ve uygulanır. Tohumlanan run'lar (temel 10/20, aday 20/20). Son tarihte deterministik değerlendirme, örtüşmeyen Wilson aralıklarıyla "tut" (keep) önerir; bilinmeyen maliyet null kalır. Sistemin keep isteği ajan için reddedilir, sahip tarafından uygulanır.

## 5. Desteklenen işlemler

| İşlem | Nasıl |
| --- | --- |
| Şirket bazında açma (opt-in), dört mod, acil durdurma, değişmez politika geçmişi, politika değişikliğinin kuru çalıştırma önizlemesi | Yalnızca sahip oturumu |
| Bildirilen sıfırlama sonrası sağlayıcı limiti kurtarması, sahip durdurması, olay bazında iptal, isteğe bağlı bekleme/günlük limit/aralık | Native deadline sahibi ve Task Retry |
| Zamanlayıcı heartbeat olmadan hedef planlaması | Native issue oluşturma + atama uyandırması, yalnızca Policy autonomy |
| Rutin duraklatma / sürdürme / zamanlama değişikliği; görev devri | Onaya bağlı; Policy autonomy'de günlük sınır altında otomatik `routine_pause` |
| Soft retirement (yumuşak emeklilik), yeniden göreve alma (reinstatement), korunan ajanlar, kapsam raporu | Onaya bağlı; native atama kontrolünde uygulanır |
| Model ve beceri (skill) değişiklikleri | Onaya bağlı; native config revizyonu; native rollback ile geri alınır |
| Sınırlı çalışan işe alımı | Native işe alıma onaya bağlı köprü; native işe alım onayı aktifleştirir |
| Performans kaydı, kontrollü deneyler, önce/sonra ölçümü, geçmiş (aranabilir, filtrelenebilir denetim kaydı), öneriler | Deneyler hariç salt okunur (onaya bağlı başlatma, sahibin uyguladığı keep/rollback) |
| Sahip bildirimleri (altı deterministik koşul, tekilleştirilmiş, 24 saat bekleme) | Sahip özetinde liste + `governance.owner_notified` activity satırı |
| Doğrulanmış dersler (lessons) ve şirket becerisine terfi | Onaya bağlı terfi; sahip tarafından geçersiz kılma (supersede) |

## 6. Desteklenmeyen işlemler (bilinçli olarak)

Bütçe artırma veya şirket limiti değiştirme; izin veya yetki değişiklikleri (`canCreateAgents: true` dahil); ajan sonlandırma veya silme; ajan birleştirme; adaptör, harness, ortam, AI bağlantısı veya router havuzu değişiklikleri; limitlerden kaçmak için sağlayıcı değiştirme; herhangi bir ajanın talimat, persona, gizli bilgi (secret), politika, denetim veya sahip değiştirmesi; bütçesi 0 olan, `ceo` rolündeki veya native onayı olmayan işe alımlar; herhangi bir yapısal değişikliğin otomatik uygulanması (yalnızca `routine_pause` ve önceden yetkilendirilmiş `experiment_rollback` otomatik uygulanabilir); idempotent olmayabilecek sağlayıcı işinin körlemesine yeniden oynatılması.

## 7. Güvenlik sınırları

- **Kimlik.** Sahip işlemleri aktif bir sahip Board oturumu veya local-trusted Board gerektirir. Board API anahtarları ve ajan kimlik bilgileri politikayı değiştiremez ve uygulama yapamaz. Native bir kartı karara bağlamak native Board davranışıdır: şirkete erişimi olan her Board üyesi veya Board API anahtarı onaylayabilir; yönetişim sahip kuralını Apply anında uygular (aktif sahip, oturum veya local-trusted, kararı veren aynı kullanıcı). Yönetilen bir işe alım yalnızca native `hire_agent` onayıyla aktifleşir; bu yüzden şirkete erişimi olan her Board aktörü onu aktifleştirebilir. Ajan çağrıları, aynı şirkette çalışan bir run'a bağlı JWT ister; gövde (body) alanları asla kimlik belirlemez (`targetAgentId`, route çağıranın kendi `agentId` değerini birleştirdiği için vardır).
- **Sahte Board kararı yok.** Yönetişim native `request_board_approval` / `hire_agent` kartları oluşturur ama onları asla karara bağlamaz; geri çekmeler native iptal veya `rejectHire` ile yapılır. Öneren onaylayamaz (native 403) ve uygulayamaz (yalnızca sahip). Otomatik uygulamalar, adı belli ve hâlâ aktif bir sahip adına yapılan sistem işlemleridir; native onay içermez.
- **Kesin bağlama.** Onay yükü (payload) istek kimliğini, parametre özetini (hash), hedefi, beklenen native revizyonu, politika revizyonunu ve son geçerlilik tarihini bağlar. Apply, şirket kilidi altında hepsini yeniden kontrol eder ve hedefi yeniden çözer; sapma, süre dolması veya politika değişikliği isteği kapatır (409).
- **İdempotency ve eşzamanlılık.** İdempotency anahtarları, açık istekler üzerinde kısmi tekil indeksler, şirket kilidi, native satır kilitleri ve beklenen revizyonlar; eşzamanlı uygulamalar tek etki üretir. Eşzamanlı çift uygulama `routine_pause`, `issue_transfer` (3A), `agent_soft_retire` (3B), `agent_set_model` ve `agent_set_skills` (5A) için test edildi; hedefler ve deneyler için eşzamanlı değerlendirme (4B). Diğer türler (`routine_resume`, `routine_set_schedule`, yeniden göreve alma (reinstatement), deney başlat/tut/geri al, `worker_hire`, `lesson_promote`, kurtarma iptali) aynı şirket kilidine ve `applyGovernanceRequest` içindeki `succeeded` kısa devresine dayanır; ayrı bir eşzamanlılık testi yoktur.
- **Varsayılan olarak reddet.** Eksik katalog, sınır veya izin listesi reddeder; öneren kapsamı kendisi veya raporlama zinciriyle sınırlıdır; korunan, yerleşik, emekliye ayrılan, sonlandırılmış ve bekleyen ajanlar gereken yerlerde reddedilir.
- **İzolasyon.** Her sorgu şirket kapsamlıdır; başka şirketin hedefleri 404, yabancı sahipler 403 alır (her test dosyasında test edildi). Okumalar native görev görünürlüğünü uygular (`issueReadSqlCondition`, `decideReads`). Denetim kaydı araması gizlenmiş veride eşleşmez; sayfa boyutu ve cursor gizli metni ele vermez. Bildirim mesajları görev başlığı içermez.
- **Kapalı demek native demek.** `mode: disabled` iken yamalanmış her native yol upstream gibi davranır (emeklilik uygulaması, attribution, kurtarma ve deneyler için test edildi; F4 tarayıcı testinde emekli bir ajana native atama kapalıyken 200 döndü). Kapalıyken bildirim gönderilmez.
- **Yönetişim kayıtlarında gizli bilgi yok.** Capabilities adaptör/çalışma zamanı yapılandırmasını veya ortam değişkenlerini asla serileştirmez; deneyler yalnızca değişen anahtarları saklar; geçmiş parametreleri temizler; dersler alınırken gizlenir (redact).

## 8. Sınırlamalar

- **Reddetme denetiminin kapsamı.** Reddedilen yönetişim yazmaları denetlenir (`governance.request_denied`). Ancak native route'lardaki retler (onay kararları) native kalır; şirkete erişimi olmayan çağıranların denemeleri (başka şirketin ajanları, kimliği doğrulanmış üye olmayanlar) diğer şirketin kaydına yazılmaz (local-trusted Board her yere erişebildiği için onun reddedilen denemeleri kaydedilir); 400/404 yanıtları kaydedilmez. Süresi dolmuş, reddedilmiş, eskimiş veya eski politika revizyonundan bir istek nedeniyle reddedilen bir apply, reddetme satırından önce isteğin kapatılmasını ve native kartın iptalini de commit eder.
- Onay kartları ad değil kimlik (id) gösterir (deterministik metin).
- Önce/sonra pencereleri zamana göre bölünür; run-revizyon damgası yalnızca `revision_mismatch` işaretler (model/beceri değişiklikleri). Sıradan, yönetilmeyen görev atamaları karıştırıcı (confounder) sayılmaz.
- AI bağlantısı olan ajanlar veya ACPX dışı runner sağlayıcıları için model değişiklikleri ve `claude_local`/`gemini_local` dışındaki adaptörler için işe alımlar desteklenmez, reddedilir.
- Bir Board kullanıcısı yönetilen native işe alım kartını düzenleyip yeniden gönderebilir; kapsam raporu sapmayı gösterir (rol bilinçli işe alma yetkisi, rol, beceriler ve bağlanmamış çalışanlar dahil) ama engellemez. Politika değişikliğinin geri çekmesi kayıt commit edildikten sonra çalışır; başarılı olana kadar (istek listesinde yeniden denenir) bir Board kullanıcısı eski kartı native olarak hâlâ onaylayabilir.
- Terfi eden ders metni, beceriyi kullanan her ajana görünür; kanıtı okuyamayan ajanlar dahil.
- Yönetişimi atlayan native yollar duruyor (ajanın kendi rutininde `PATCH /routines/:id`, `tasks:assign` ile native yeniden atama, yeni ajanlar için Board onayı kapalıyken native çalışan oluşturma); kapsam raporu bunları listeler.
- Faz 2–5 arayüz bölümleri tek kullanımlık bir local-trusted örnekte headless Chromium ile bir kez denendi (progress.md "Browser smoke"): her bölüm konsol hatası olmadan gerçek veriyle açıldı ve yönetişim kapalıyken native ayarlar sayfası çalıştı. Deney satırları, öneri kartları, terfi etmiş dersler ve model, beceri, işe alım, rutin ve devir istek satırları orada veri içermiyordu ve tarayıcıda denenmedi; bunlar typecheck ve sunucu testlerine dayanır. Dolu bir sahip bildirimi listesi, karanlık tema ve mobil genişlikler de tarayıcıda denenmedi.
- Sahip bildirimleri, sahip özetinde yönetişime ait bir liste ve `governance.owner_notified` activity satırlarıdır. Native "Needs you" akışı veya sohbet bağlayıcıları üzerinden iletilmezler; sahip bazında kapatılamazlar (koşulla birlikte temizlenirler); sabit eşikler kullanırlar (24 saat bekleme, 2 saat hedef takılması, 24 saat deney kararı, 7 günlük işe alım geri çekme penceresi); her 15 dakikada değerlendirildikleri için arada ortaya çıkıp kaybolan bir koşul raporlanmaz. Her koşul sorgusu değerlendirme başına en fazla 500 konu okur; bu sınırın ötesindeki konular sayı sınırın altına düşene kadar ne gönderilir ne de kapatılır.
- Denetim kaydı, History filtre setinden ibarettir (aktör, tür/eylem, varlık, ajan, sonuç; tür, durum ve gerekçe/özet üzerinde metin). Diğer parametreleri veya ayrıntı alanlarını aramaz; 300 karakterlik gösterim sınırının ötesindeki gerekçe/özet metni eşleşmez. Çağıranın okuyamadığı çok sayıda kayıt üzerinde arama, bir sayfa döndürmeden önce daha fazla tarar (500 satıra kadar gruplar halinde).
- Politika önizlemesi, kaydetmenin kendisinin hesapladığı etkileri raporlar (istek kapatma, deney kararları, yönetilen işe alım geri çekme). Önceden yetkilendirilmiş otomatik uygulama altındaki bekleyen bir geri alma "uygulandı" değil "uygun" (`rollback_auto_apply_eligible`) olarak raporlanır, çünkü aday revizyon ve günlük limit kontrolleri kayıt anında yapılır. Bu işlemlerin native yan etkileri (ör. native kartın kendi bildirimleri) listelenmez.
- Bazı test dosyaları, test veritabanından uzun yaşayan native uyandırmalar yüzünden kapanışta `CONNECTION_ENDED` / başarısız sorgu kaydı basar. Tam test yükü altında arada bir `socket hang up` veya zamanlama hatası görüldü ve tekrar çalıştırmada geçti (progress.md'de kayıtlı).

## 9. Kalan işler

1. Bu turun değişikliklerini (F1–F5) commit etmek, ardından `node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --check` çalıştırmak. Faz 5 ve son artım zaten `4836e45f2` olarak commit edildi; değişen pinlenmiş dosyaların (`packages/shared/src/governance.ts`, `index.ts`) pin'leri zaten `git hash-object` ile aynı.
2. İsteğe bağlı: bu tür veriler oluştuğunda deney satırlarını, öneri kartlarını, terfi etmiş dersleri ve model, beceri, işe alım, rutin ve devir istek satırlarını tarayıcıda denemek (Faz 2–5 arayüzünün geri kalanı denendi, bkz. Sınırlamalar).
3. Tetikleyici (trigger) açma/kapama türü, native run durdurmalı devir, emekliye ayrılan bir ajanın görevlerinin toplu devri.
4. Route'a özel mantık servis olarak kullanılabilir olunca daha fazla işe alım adaptörü ve AI bağlantısına bağlı model değişiklikleri.
5. Önce/sonra pencerelerini kayıtlı run damgasına göre bölmek; `registry_truncated` için bir test.
6. Bir görev alt kümesinde canary deneyler, beceri setini kohort boyutu yapmak, terfi eden derslerin ölçülen etkisi, ajanın önerdiği supersede.
7. İsteğe bağlı: sahip bildirimlerini native "Needs you" akışı veya sohbet bağlayıcıları üzerinden iletmek, sahibin kapatabilmesi, politikayla ayarlanabilen bildirim eşikleri. (Spec bölüm 14 maddeleri tamamlandı: politika önizlemesi, aranabilir ve filtrelenebilir denetim kaydı, tekilleştirilmiş sahip bildirimleri.)
8. İsteğe bağlı: native onay route'unda yönetişimi bilen bir kontrol (yönetişim kartları için yalnızca sahip kararı) ve İdempotency ve eşzamanlılık bölümünde sayılan türler için ayrı eşzamanlı uygulama testleri.

## 10. Uygulanan ve planlanan

Bölüm 4 ve 5'teki her şey uygulanmıştır ve bu depodaki otomatik testlerle kapsanmıştır (F1–F4 dahil; bunlar henüz commit edilmemiştir, bkz. bölüm 1). Sağlayıcı ve model adaptörleri **yalnızca testlerde** sahtedir (mock). Bölüm 9'daki maddeler planlanmıştır ve uygulanmamıştır. Üretim kodunda hiçbir şey sahte değer döndürmez; eksik veri arayüzde "Unknown" veya açık bir boş durum metniyle etiketlenir.

## Düzeltme: import döngüsü

`recovery-deadline-acceptance.test.ts` dosyasının import aşamasında düşmesi ilgisiz değildi: `4836e45f2` commit'inde `policy.ts` içinden `hire-kinds.ts` modülünün statik olarak içe aktarılması, `task-retry` ve kurtarma sahiplik modülleri üzerinden bir döngü oluşturuyordu. Geçici bir worktree'de commit commit denenerek bulundu; `policy.ts` içinde `hire-kinds` artık gerektiğinde (lazy) yükleniyor. `governance-import-cycle.test.ts` bu hatayı yakalıyor (`4836e45f2` üzerinde düşüyor, şimdi geçiyor). Test dosyası yeniden yükleniyor (ortam gerektirdiği için 19 test atlanıyor, yönetişimden önceki gibi).
