# ZeuTab

Her normal Chrome penceresinin en sağında Chrome’un kendi Yeni Sekme sayfasını hazır tutar.

[![Chrome Web Mağazası’ndan yükle](docs/install-tr.svg)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc)

[English](README.md) · [Web sitesi](https://zeutab.zeuleg.dev/tr/) · [Gizlilik politikası](https://zeutab.zeuleg.dev/tr/privacy/) · [Hata bildirimi](https://github.com/ZeuLeg/ZeuTab/issues)

[![Mağaza sürümü](https://img.shields.io/chrome-web-store/v/ledajppmmfoidadoeiemakaahiecabdc?label=s%C3%BCr%C3%BCm)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc) [![CI](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml/badge.svg)](https://github.com/ZeuLeg/ZeuTab/actions/workflows/ci.yml)
<!-- Mağazada kullanıcı sayısı görünür olduğunda etkinleştirin.
[![Kullanıcı sayısı](https://img.shields.io/chrome-web-store/users/ledajppmmfoidadoeiemakaahiecabdc?label=kullan%C4%B1c%C4%B1)](https://chromewebstore.google.com/detail/zeutab/ledajppmmfoidadoeiemakaahiecabdc)
-->

Masaüstü Chrome’da **Chrome’a ekle** seçeneğini kullanın. Otomatik sekme yönetimini başlatmak için ilk açılışta **ZeuTab’ı etkinleştir** seçeneğini seçin. Onayınızı istediğiniz zaman eklenti simgesinden geri çekebilirsiniz.

![En sağdaki Yeni Sekmede bir site açılınca sağda yeni bir sekme belirir. Site kapatılınca odak bu sekmeye döner.](docs/zeutab-demo.svg)

## Nasıl çalışır?

- Her normal pencerede en sağda bir Yeni Sekme tutar.
- Bu sekmeden başka bir sayfaya gittiğinizde yeni bir boş sekme hazırlar.
- Aktif sekmeyi kapattığınızda Chrome güvenli şekilde izin verirse odağı Yeni Sekme sayfasına taşır.
- Arka plandaki sekmeleri kapatırken odağı değiştirmez.
- Yalnızca yeni oluşturulduğuna dair kanıt bulunan fazladan sabitlenmemiş, gruplandırılmamış ve Bölünmüş Görünüm (Split View) dışında kalan Yeni Sekmeleri kapatır. Geri giderek Yeni Sekmeye döndüğünüzde o sekme, ileri geçmişi silinmeden yeni anchor olabilir. Geçmişi belirsiz veya geçmiş içerebilecek sekmeleri, ayrıca sabitlenmiş, gruplanmış ve Bölünmüş Görünüm içindeki sekmeleri korur. Kullanılmamış sekme kanıtı yalnızca çalışan service worker belleğinde tutulur; worker yeniden başladığında veya onay yeniden verildiğinde mevcut Yeni Sekmeler açık kalabilir.

Hesap veya özel Yeni Sekme tasarımı gerektirmez. İlk kullanımda açık onay verilene kadar sekme yönetimi kapalıdır. Bu belirli sekme düzenini tercih eden masaüstü Chrome kullanıcıları için geliştirilmiştir.

## Kaynak koddan kurulum (geliştiriciler için)

ZeuTab masaüstü Google Chrome 115 ve üzerini hedefler. Güvenlik için Chrome'u güncel kararlı sürümde tutun. Diğer Chromium tarayıcıları doğrulanmamıştır.

1. [Kaynak ZIP dosyasını indirin](https://github.com/ZeuLeg/ZeuTab/archive/refs/heads/main.zip) ve çıkarın.
2. Node.js 24 ve npm ile kaynak klasöründe `npm ci` ve `npm run build` komutlarını çalıştırın.
3. Chrome'da `chrome://extensions` adresini açın ve **Geliştirici modu** seçeneğini etkinleştirin.
4. **Paketlenmemiş öğe yükle** düğmesini kullanarak oluşturulan `dist/` klasörünü seçin.
5. Başlangıç ekranındaki açıklamayı okuyun ve sekme yönetimini istiyorsanız **ZeuTab’ı etkinleştir** seçeneğini kullanın. Eklenti simgesi de bu ayarları açar.

Service worker ve onay sayfası sırasıyla WebWorker ve DOM ortamlarına yönelik ayrı, sıkı TypeScript kontrollerinden geçer. Node.js ve npm yalnızca TypeScript kaynak kodunu derlemek için gerekir; oluşturulan eklenti Chrome'da doğrudan çalışır. Bu yöntemle yüklenen eklentiyi elle güncellemeniz gerekir. ZeuTab ayarlarından onayınızı geri çekebilirsiniz. Tarayıcı düzeyindeki izni kaldırmak için Chrome uzantılar sayfasından uzantıyı devre dışı bırakın veya kaldırın.

## Gizlilik

ZeuTab, Chrome’un Yeni Sekme sayfasını tanımak için `tabs` izniyle sekmelerin mevcut ve yüklenmekte olan adreslerini (`url` ve `pendingUrl`) cihazınızda kontrol eder. Chrome bu nedenle tarama geçmişiyle ilgili geniş kapsamlı bir uyarı gösterebilir. `storage.local` yalnızca onay sürümünü ve başlangıç ekranının gösterildiği bilgisini tutar; `storage.session` yalnızca geçici sayısal sekme/pencere kurtarma bilgilerini ve ön planda kullanıcı etkileşimi olmadan gerçekleşen ardışık otomatik Yeni Sekme oluşturma girişimlerini (örneğin rakip eklenti yönlendirmelerine veya değiştirmelerine karşı) sınırlayan pencere başına geçici sayısal güvenlik sınırı sayaç/bayraklarını tutar. Onay verilmeden sekme olaylarının içeriği incelenmez, sekmeler sorgulanmaz veya değiştirilmez. Onay geri çekildiğinde worker değişikliği alınca yeni işlemler durdurulur, controller’lar bırakılır ve oturum ipuçlarının silinmesi istenir. Chrome’a önceden gönderilmiş işlemler tamamlanabilir. Zorunlu tarayıcı izni uzantı kurulu ve etkin kaldığı sürece geçerlidir. ZeuTab yalnızca normal, gizli olmayan pencerelerde çalışır. Chrome manifesti gizli modda etkinleştirilmesini engeller. ZeuTab tarama geçmişini kalıcı olarak saklamaz veya sekme verilerini dışarı göndermez.

## Geliştirme ve destek

[Mağaza paketini kaynak kodla karşılaştırın](docs/verify-store.md) · [Öneri ve geri bildirim gönderin](https://github.com/ZeuLeg/ZeuTab/issues/new/choose)

[Geliştirme komutları](README.md#development) · [Katkı rehberi](CONTRIBUTING.md) · [Hata bildirimi](https://github.com/ZeuLeg/ZeuTab/issues) · [MIT lisansı](LICENSE)
