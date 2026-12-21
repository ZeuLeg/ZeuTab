# Chrome Web Store — Yayın Kontrol Listesi

Hedef: mevcut özel (Private) ZeuTab mağaza kaydını, aynı eklenti kimliği korunarak Public yapmak. Yeni bir mağaza kaydı açma. Bu dosya hazırlık rehberidir; Dashboard'da yapılmış bir işlem veya Google onayı anlamına gelmez.

## Tek amaç ve izinler

ZeuTab, normal ve gizli olmayan Chrome pencerelerinde en sağda bir sabitlenmemiş, gruplandırılmamış ve Bölünmüş Görünüm dışında kalan gerçek Yeni Sekme sayfasını hazır tutar. Yalnızca yeni oluşturulduğuna dair kanıt bulunan fazladan uygun Yeni Sekmeleri kapatır, geçmişi olabilecek veya sabitlenmiş, gruplanmış veya Bölünmüş Görünüm içindeki sekmeleri korur ve aktif sekme kapandığında odağı anchor'a yönlendirir.

| İzin | Gerekçe |
| --- | --- |
| `tabs` | Var olan sekmelerde `url` ve `pendingUrl` alanlarından Chrome'un gerçek Yeni Sekme sayfasını belirlemek; sekme/pencere kimliği, konum, aktiflik, pin, grup ve Bölünmüş Görünüm durumuyla güvenli biçimde yönetmek. |
| `storage` | `chrome.storage.local`: onay sürümü ve başlangıç ekranının gösterilme durumu. `chrome.storage.session`: pencere başına son bilinen aktif sekmenin sayısal kimliğini, MV3 service worker yeniden başladığında kurtarma ipucu olarak tutmak. Kullanılmamış Yeni Sekme kanıtları yalnızca çalışan worker belleğinde tutulur; depolamadan geri yüklenmez. |

`tabs` izni daha geniş tab metadata erişimi sağlar, fakat ZeuTab başlık ve favicon URL'sini kullanmaz. Tek bir geçici aktif sekmeye izin veren `activeTab`, otomatik çok pencereli çalışma için yeterli değildir. Host permissions, `history`, `cookies`, `scripting`, `tabGroups` ve içerik betikleri yoktur. Eklenti gizli modda etkinleştirilemez.

## Gizlilik ve veri işleme

- [Gizlilik politikası (EN/TR)](https://zeutab.zeuleg.dev/privacy/) — 19 Aralık 2026'da mevcut sayfanın HTTPS üzerinden açıldığı doğrulandı. Site kaynak kodu [ZeuLeg/zeutab-site](https://github.com/ZeuLeg/zeutab-site) deposunda. Gizlilik politikasının PR #6 ile güncellenmiş sürümü 19 Aralık 2026’da GitHub Pages dağıtımı ve canlı HTTPS üzerinden doğrulandı. Onay akışı için politika metnini ayrıca güncelle.
- Açık sekme URL'leri yalnızca cihaz üzerinde New Tab tespiti için geçici olarak incelenir. Ziyaret geçmişi, sayfa içeriği ve kişisel iletişimler toplanmaz veya saklanmaz. Sayısal oturum ipuçları Chrome belleğindedir; uzantı kapatıldığında, yeniden yüklendiğinde, güncellendiğinde veya Chrome yeniden başlatıldığında temizlenir.
- Harici sunucuya veri aktarımı, analytics, reklam, hesap, uzak kod veya runtime npm dependency yoktur. Yerel hata tanılaması için sabit işlem mesajları ve sınırlı sayısal kimlik bilgileri bulunabilir; hata nesnelerinin ham içeriği loglanmaz (bu değişiklik sonraki sürümle gelir).
- Web sitesinin barındırma günlükleri ve kullanıcının kendi isteğiyle gönderdiği destek e-postası, eklentinin veri işleme davranışından ayrıdır.
- Güncel Chrome [Disclosure Requirements](https://developer.chrome.com/docs/webstore/program-policies/disclosure-requirements) ve [User Data FAQ, soru 10](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) veriyi işleyen ürünlere yönelik açık bilgilendirme ve kullanıcı onayı şartlarını açıklıyor. ZeuTab’ın yeni sürümü, kurulum veya önceki sürümden geçişte kullanıcıya cihaz üzerindeki işlemleri açıklar ve onay verilene kadar sekme yönetimini başlatmaz. Ayarlardan onay geri çekilebilir; worker değişikliği alınca yeni işlemler engellenir ve oturum ipuçlarının silinmesi istenir. Chrome’a önceden gönderilmiş işlemler tamamlanabilir. Temel işlev için gerekli `tabs` izni zorunlu kalır. **Public yayın öncesi** gerçek ürün akışını Chrome 115 ve güncel Chrome’da doğrula; gizlilik politikasını güncelle. Google’ın mağaza incelemesinin sonucunu garanti kabul etme.
- Veri toplama kutucuklarını canlı Dashboard'daki tanım ve gerçek veri akışıyla karşılaştır. Eklentinin cihaz dışına kullanıcı verisi göndermediği doğru; bunun yerel URL işlemesinin beyan edilmemesi anlamına geldiğini varsayma. Google'ın [16 Aralık 2026 duyurusu](https://developer.chrome.com/blog/cws-updates-dec-2026) Ocak 2027'de açık "veri toplamıyorum" seçeneği, diğer veri kategorisi ve geçerli politika URL'si zorunluluğu öngörüyor. Geçiş tarihlerini Dashboard'da kontrol et.

### Privacy practices — taslak İngilizce metinler

**Single purpose:** Keep one native, unpinned and ungrouped Chrome New Tab outside Split View ready at the far right of each regular window, and manage its position and focus when tabs change or close.

**tabs:** Required to inspect tab URLs and pending URLs locally to identify native New Tabs, distinguish user-organized tabs, and keep the anchor positioned and focused correctly across regular windows. No tab URLs or browsing activity are sent off-device or retained as browsing history.

**storage:** Required for a temporary numeric window-to-active-tab recovery hint in Chrome's in-memory session storage, so the extension can recover after Manifest V3 service-worker suspension. It also stores the consent version and onboarding flag locally. It does not store visited URLs or page content.

**Remote code:** No. All executable extension code is packaged locally.

Bu metinler henüz Dashboard'a kaydedilmedi. Gerçek sürümle karşılaştırıp son onayı al; Limited Use sertifikasyonu kullanıcı adına otomatik kabul edilmez.

## Yayın öncesi kontrol

- [ ] Gizlilik politikası değişikliklerini birleştir, GitHub Pages dağıtımını ve güncel HTTPS sayfasını doğrula.
- [ ] Kullanıcıya dönük açıklama ve onay gereksiniminin nasıl karşılandığını doğrula; açık kalan uyuşmazlıkları gidermeden gönderme.
- [ ] Sıradaki özellikleri tamamla; izinler, davranış ve politika metni değiştiyse yeniden incele.
- [ ] Mevcut özel kaydın sürümünü Dashboard'da kontrol et; yeni paketin manifest sürümünü ve package.json/lockfile sürümünü uyumlu biçimde artır.
- [ ] CI'da Chrome 115 ve güncel kararlı Chrome ile test et; doğrulanmış checkout'tan `npm run package` ve `npm run test:release-artifact`.
- [ ] GitHub release oluştur ve CI'da test edilen aynı ZIP'i kullan.
- [ ] Mağaza görselleri: 128×128 ikon; en az 1 (en fazla 5) gerçek kullanım ekran görüntüsü, tercihen 1280×800 (640×400 kabul edilir); **440×280 küçük promo görseli zorunlu**; 1400×560 marquee isteğe bağlı.
- [ ] EN/TR mağaza açıklamaları, kategori/dil, web sitesi ve destek bağlantısı; duplicate New Tab kapatma, focus davranışı ve yerel URL işleme açıkça belirtilmeli.
- [ ] Privacy practices: tek amaç, iki izin gerekçesi, uzak kod yok, gerçek veri kullanımı beyanı, Limited Use sertifikasyonu ve politika URL'si.
- [ ] Dashboard'daki geliştirici hesabı, doğrulama ve dağıtım gereksinimlerini kontrol et. Mevcut öğenin ID'sini ve yüklü sürümünü koru.
- [ ] Kullanıcının yayın onayından sonra mevcut öğeye ZIP yükle, Distribution > Public seç; hedef bölgeleri doğrula.
- [ ] İncelemeye gönder; zamanlamayı kontrol etmek için mümkünse deferred publishing kullan. Google onayını bekle.
- [ ] Onaydan sonra ayrıca public yayını doğrula: mağaza URL'si, görünürlük ve doğru sürüm. Özel testçi olmayan bir oturumdan yüklenebilirliği kontrol et.

## Resmî kaynaklar

- [Chrome Web Store Program Policies](https://developer.chrome.com/docs/webstore/program-policies/policies)
- [User Data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq)
- [Privacy practices form](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)
- [Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs) ve [Storage API](https://developer.chrome.com/docs/extensions/reference/api/storage)
- [Mağaza açıklaması](https://developer.chrome.com/docs/webstore/cws-dashboard-listing), [görseller](https://developer.chrome.com/docs/webstore/images)
- [Dağıtım](https://developer.chrome.com/docs/webstore/cws-dashboard-distribution) ve [mevcut öğeyi güncelleme](https://developer.chrome.com/docs/webstore/update/)

## Paket içeriği

`npm run package`, derlenmiş JavaScript modüllerini, manifesti, dört PNG ikonu, iki yerelleştirme dosyasını ve onay ekranı varlıklarını deterministik bir ZIP olarak üretir. TypeScript kaynakları, testler, node_modules ve geliştirme araçları pakete dahil edilmez. CI en düşük ve güncel Chrome sürümlerinde çıkarılmış ZIP'i doğrular.
