# ZeuTab

Her normal Chrome penceresinin en sağında bir gerçek Yeni Sekme sayfasını hazır tutan, gizlilik odaklı tarayıcı eklentisi.

[English](README.md) · [Web sitesi](https://zeutab.zeuleg.dev/) · [Gizlilik politikası](https://zeutab.zeuleg.dev/privacy/)

## Nasıl çalışır?

- En sağda bir gerçek Yeni Sekme sayfası tutar.
- Bu sekmeden başka bir sayfaya gittiğinizde yeni bir boş sekme hazırlar.
- Aktif sekmeyi kapattığınızda Yeni Sekme sayfasına dönmenizi sağlar.
- Arka plandaki sekmeleri kapatırken odağı değiştirmez.
- Yalnızca yeni oluşturulduğuna dair kanıt bulunan fazladan sabitlenmemiş, gruplandırılmamış ve Bölünmüş Görünüm (Split View) dışında kalan Yeni Sekmeleri kapatır. Geri giderek Yeni Sekmeye döndüğünüzde o sekme, ileri geçmişi silinmeden yeni anchor olabilir. Geçmişi belirsiz veya geçmiş içerebilecek sekmeleri, ayrıca sabitlenmiş, gruplanmış ve Bölünmüş Görünüm içindeki sekmeleri korur. Kullanılmamış sekme kanıtı yalnızca çalışan service worker belleğinde tutulur; worker yeniden başladığında veya onay yeniden verildiğinde mevcut Yeni Sekmeler açık kalabilir.

Hesap veya özel Yeni Sekme tasarımı gerektirmez. İlk kullanımda açık onay verilene kadar sekme yönetimi kapalıdır. Bu belirli sekme düzenini tercih eden masaüstü Chrome kullanıcıları için geliştirilmiştir.

## Kaynak kodundan kurulum

ZeuTab masaüstü Google Chrome 115 ve üzerini hedefler. Güvenlik için Chrome'u güncel kararlı sürümde tutun. Diğer Chromium tarayıcıları doğrulanmamıştır.

1. [Kaynak ZIP dosyasını indirin](https://github.com/ZeuLeg/ZeuTab/archive/refs/heads/main.zip) ve çıkarın.
2. Node.js 24 ve npm ile kaynak klasöründe `npm ci` ve `npm run build` komutlarını çalıştırın.
3. Chrome'da `chrome://extensions` adresini açın ve **Geliştirici modu** seçeneğini etkinleştirin.
4. **Paketlenmemiş öğe yükle** düğmesini kullanarak oluşturulan `dist/` klasörünü seçin.
5. Başlangıç ekranındaki açıklamayı okuyun ve sekme yönetimini istiyorsanız **ZeuTab’ı etkinleştir** seçeneğini kullanın. Eklenti simgesi de bu ayarları açar.

Service worker ve onay sayfası sırasıyla WebWorker ve DOM ortamlarına yönelik ayrı, sıkı TypeScript kontrollerinden geçer. Node.js ve npm yalnızca TypeScript kaynak kodunu derlemek için gerekir; oluşturulan eklenti Chrome'da doğrudan çalışır. Bu yöntemle yüklenen eklentiyi elle güncellemeniz gerekir. ZeuTab ayarlarından onayınızı geri çekebilirsiniz. Tarayıcı düzeyindeki izni kaldırmak için Chrome uzantılar sayfasından uzantıyı devre dışı bırakın veya kaldırın.

## Gizlilik

`tabs` izni sekmeleri tanımak ve yönetmek için kullanılır; Chrome geniş kapsamlı bir izin uyarısı gösterebilir. `storage.local` yalnızca onay sürümünü ve başlangıç ekranının gösterildiği bilgisini tutar; `storage.session` yalnızca geçici sayısal sekme/pencere kurtarma bilgilerini tutar. Onay verilmeden sekme olaylarının içeriği incelenmez, sekmeler sorgulanmaz veya değiştirilmez. Onay geri çekildiğinde worker değişikliği alınca yeni işlemler durdurulur, controller’lar bırakılır ve oturum ipuçlarının silinmesi istenir. Chrome’a önceden gönderilmiş işlemler tamamlanabilir. Zorunlu tarayıcı izni uzantı kurulu ve etkin kaldığı sürece geçerlidir. ZeuTab yalnızca normal, gizli olmayan pencerelerde çalışır. Chrome manifesti gizli modda etkinleştirilmesini engeller. ZeuTab tarama geçmişini kalıcı olarak saklamaz veya sekme verilerini dışarı göndermez.

## Geliştirme ve destek

[Geliştirme komutları](README.md#development) · [Katkı rehberi](CONTRIBUTING.md) · [Hata bildirimi](https://github.com/ZeuLeg/ZeuTab/issues) · [MIT lisansı](LICENSE)
