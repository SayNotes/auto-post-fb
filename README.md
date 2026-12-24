# FB Group AutoPost — Ekstensi Chrome 1-Klik Multi Grup

Ekstensi Chrome (Manifest V3) untuk memposting teks, multi-foto, dan variasi kalimat otomatis (**Spintax**) ke banyak grup Facebook sekaligus hanya dengan **1 klik**, langsung memakai akun Facebook yang sudah login di Chrome Anda.

## Fitur Utama

- **1-Klik Posting Multi-Grup**: Pilih grup target, tulis caption, unggah gambar, lalu klik satu tombol.
- **Side Panel Chrome**: Panel tetap terbuka di samping tab Facebook sehingga proses upload foto, antrean, dan progress dapat dipantau secara langsung tanpa menutup saat berpindah tab.
- **Scan Grup FB Otomatis**: Ambil daftar grup yang sudah Anda ikuti di Facebook (`facebook.com/groups/joins/`) otomatis dengan 1 klik (hasil scan tidak langsung tercentang), atau tambah manual/import bulk URL & JSON.
- **Profil Grup Tersimpan (Preset)**: Simpan kombinasi grup tertentu ke dalam profil (misalnya *Jual Beli Jakarta*, *Properti*, *Komunitas*) agar tinggal pilih 1 kali dari tab **Tulis** maupun tab **Grup** tanpa mencentang ulang satu per satu. Termasuk dukungan Export/Import JSON.
- **Spintax & Placeholder Dinamis**:
  - Variasi bersarang: `{Halo|Hai|{Permisi|Assalamualaikum}} {kak|teman-teman}!`
  - Placeholder otomatis: `{{grup}}` (nama grup), `{{tanggal}}`, `{{jam}}`, dan `{{acak}}` (kode unik 4 karakter).
- **Multi-Foto**: Mendukung drag & drop hingga 10 gambar per postingan (tersimpan di IndexedDB browser).
- **Preset Kampanye (1 Paket Lengkap)**: Simpan kombinasi **caption + komentar pertama + kumpulan foto + profil grup target** ke dalam satu preset kampanye — tinggal pilih kampanye lalu klik Posting tanpa upload ulang foto.
- **Auto Komentar Pertama (Link di Komentar)**: Otomatis memposting komentar pertama (mendukung Spintax & placeholder, cocok untuk link WA/marketplace) sesaat setelah postingan terbit. Otomatis dilewati bila grup menerapkan persetujuan admin.
- **Lanjut ke Preset Berikutnya**: Setelah satu preset selesai di semua grupnya, antrean otomatis lanjut ke preset lain sesuai urutan di daftar (bisa diubah dengan tombol ↑), dengan teks, foto, komentar, dan grup milik preset itu. Preset yang tidak diinginkan bisa dihilangkan centangnya, dan tombol **Preset Berikutnya** melompati sisa grup preset yang sedang berjalan.
- **Jeda Acak & Batas Harian**: Jeda default 2–5 menit antar postingan dan batas 20 postingan per hari. Jedanya bisa diubah, dan batas harian bersifat opsional (bisa dimatikan di tab **Atur**). Jika aktif, antrean dijeda saat batasnya tercapai.
- **Konfirmasi Sebelum Kirim**: Menampilkan jumlah postingan, sisa batas harian, dan grup yang baru saja diposting.
- **Notifikasi Chrome**: Muncul saat antrean selesai atau dijeda otomatis.
- **Mode Uji Coba (Dry Run)**: Isi teks & gambar ke kotak posting Facebook tanpa menekan tombol Posting untuk mengecek hasil terlebih dahulu.
- **Jeda Otomatis Saat Checkpoint**: Jika Facebook meminta login ulang atau verifikasi keamanan, antrean otomatis dijeda agar Anda bisa menyelesaikannya secara manual lalu klik **Lanjutkan**.

## Cara Memasang di Google Chrome

1. Buka Google Chrome dan ketik `chrome://extensions` di address bar.
2. Aktifkan **Developer mode** (Mode pengembang) di pojok kanan atas.
3. Klik tombol **Load unpacked** (Muat yang belum dibuka paketnya).
4. Pilih folder `D:\auto-post-fb`.
5. Sematkan (Pin) ikon **FB AutoPost** di toolbar Chrome agar mudah diakses.

## Cara Menggunakan

1. Pastikan Anda sudah login ke akun Facebook di Chrome.
2. Klik ikon **FB AutoPost** di toolbar Chrome untuk membuka Side Panel.
3. Buka tab **Grup**:
   - Klik **Scan Grup Saya** untuk mengambil daftar grup Anda otomatis, atau
   - Klik **+ Tambah / Import** untuk menempel daftar link grup (1 link per baris).
   - Centang grup-grup yang ingin diposting.
4. Buka tab **Tulis**:
   - Tulis caption (gunakan Spintax seperti `{Halo|Hai}` dan `{{grup}}` agar unik di setiap grup).
   - Unggah foto (opsional, bisa lebih dari satu).
   - Disarankan aktifkan **Mode Uji Coba** dulu pada percobaan pertama untuk memastikan semuanya berjalan lancar.
5. (Opsional) Aktifkan **Lanjut ke Preset Berikutnya** untuk memposting beberapa preset berurutan.
6. Klik tombol **Posting ke X Grup** di bagian bawah, lalu periksa ringkasan konfirmasinya.
7. Pantau status tiap grup, hitung mundur jeda, dan log aktivitas di tab **Antrean**. Jika ada grup yang gagal, klik **Ulangi yang gagal**.

## Struktur File

```text
D:\auto-post-fb\
├── manifest.json          # Konfigurasi Chrome Extension Manifest V3
├── background.js          # Pengatur antrean, jeda aman (alarm + timer), dan tab kerja
├── panel.html             # Antarmuka Side Panel
├── panel.css              # Gaya antarmuka dark minimalist
├── panel.js               # Logika UI, manajemen grup, template, dan pratinjau Spintax
├── content/
│   ├── fb-poster.js       # Skrip pengisi teks (Lexical), unggah foto, dan klik Posting di FB
│   └── fb-scanner.js      # Skrip pemindai daftar grup FB yang diikuti pengguna
├── lib/
│   ├── spintax.js         # Mesin parser & validator Spintax + placeholder dinamis
│   ├── url-utils.js       # Normalisasi URL grup Facebook & parser import bulk
│   ├── media-db.js        # Penyimpanan gambar draf, kampanye, dan antrean di IndexedDB
│   ├── safety.js          # Pengaturan default, jeda, dan batas harian
│   ├── preset-chain.js    # Penyusun antrean beberapa preset
│   ├── worker-recovery.js # Pemulihan antrean & pengecekan halaman tujuan
│   ├── campaigns.js       # Preset kampanye
│   ├── group-profiles.js  # Profil grup
│   ├── backup.js          # Backup & restore lengkap
│   └── eta.js             # Estimasi waktu selesai
├── icons/                 # Ikon ekstensi (16px, 48px, 128px)
└── tests/
    ├── utils.test.mjs     # Tes modul lib dan skrip halaman Facebook
    ├── queue-*.test.mjs   # Tes perilaku antrean (kontrol, pengaman, preset)
    └── helpers/           # Chrome tiruan untuk tes antrean
```

## Menjalankan Unit Test (Opsional)

```powershell
cd D:\auto-post-fb
npm test
```

## Catatan Risiko

Facebook melarang otomatisasi tanpa izin. Jeda dan batas harian mengurangi risiko pembatasan akun, tetapi tidak menghilangkannya.
