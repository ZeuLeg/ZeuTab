# Chrome Web Store — Yayın Rehberi

Bu dosya, ZeuTab'ı Chrome Web Store'a yayınlamadan önce bilmen gerekenleri özetler.
Şu an yayın planlanmıyor; hazır olduğunda adım adım buraya bak.

## Artılar

- **Keşfedilebilirlik** — Store araması sayesinde `tabs` veya `new tab` arayan kullanıcılar seni bulabilir.
- **Otomatik güncelleme** — Kullanıcılar yeni sürümü elle indirmez; Chrome sessizce günceller.
- **Güven** — Doğrulanmış yayıncı hesabı, kullanıcılara daha fazla güven verir.
- **Kolay kurulum** — Sıradan kullanıcılar Developer mode açmak zorunda kalmaz.
- **İstatistik** — Yükleme sayısı, hata raporu ve kullanıcı yorumlarına erişim.

## Eksiler

- **$5 tek seferlik kayıt ücreti** — Google developer hesabı için.
- **İnceleme süreci** — Sürüm gönderimleri Google incelemesinden geçer.
- **Privacy policy** — ZeuTab tab URL'lerini yalnızca New Tab tespiti için yerel olarak okur; veri toplamadığını ve aktarmadığını açıkça belirtmek gerekir.
- **`tabs` izni uyarısı** — Chrome bu iznin geniş kapsamını kullanıcıya gösterebilir.
- **Bakım yükü** — Politika veya mağaza gereksinimleri değişebilir.

## İzinler

- `tabs`: `chrome://newtab/` anchor'ını tanımak, sekmeleri konumlandırmak ve aktif sekme kapanınca odağı yönetmek için.
- `storage`: yalnızca `storage.session` kullanılır; pencere başına aktif tab ID'si Chrome oturumu boyunca düşük otoriteli kurtarma ipucu olarak tutulur. Browsing history saklanmaz ve hiçbir tab verisi dışarı gönderilmez.

Gizli mod desteklenmez: manifestte `"incognito": "not_allowed"` ile gizli modda etkinleştirme engellenir.

## Tarayıcı uyumluluğu

Minimum Chrome sürümü: 115 (Manifest V3). CI asgari Chrome for Testing sürümünü ve güncel kararlı sürümü ayrı ayrı doğrular. Kullanıcılara güncel Chrome önerilir.

## Yayın Öncesi Checklist

- [ ] Privacy policy metni yaz ve bir URL'de yayınla
- [ ] Store görsellerini hazırla
  - 1280×800 ekran görüntüsü
  - 440×280 küçük promo görseli (opsiyonel)
  - 1400×560 büyük promo banner (opsiyonel)
- [ ] Store açıklaması yaz — İngilizce ve Türkçe
- [ ] `npm run package` ile `zeutab.zip` oluştur
- [ ] `npm run test:release-artifact` ile ZIP içeriğini ve çıkarılmış paketi gerçek Chrome'da doğrula
- [ ] Chrome Web Store Developer Dashboard'a giriş yap
- [ ] Gerekirse kayıt ücretini öde
- [ ] Paketi yükle ve incelemeye gönder

## `npm run package` Ne Üretir?

`npm run package`, TypeScript kaynaklarını temiz bir `dist/` klasörüne derler; yalnızca derlenmiş JavaScript modüllerini, manifesti, ikonları ve yerelleştirme dosyalarını arşivler. CI paketi checkout edilen commit üzerinden doğrular. ZIP içeriği:

```text
zeutab.zip
├── manifest.json
├── src/
│   ├── anchor.js
│   ├── background.js
│   ├── chrome-adapter.js
│   ├── constants.js
│   ├── reconcile-plan.js
│   ├── tab-mutation-policy.js
│   ├── window-controller-contract.js
│   ├── window-controller-effects.js
│   ├── window-controller-runtime.js
│   ├── window-controller-session.js
│   └── window-controller.js
├── icons/
│   ├── icon16.png
│   ├── icon32.png
│   ├── icon48.png
│   └── icon128.png
└── _locales/
    ├── en/messages.json
    └── tr/messages.json
```

Test dosyaları, `node_modules`, `package.json` ve diğer geliştirici araçları pakete dahil edilmez.
