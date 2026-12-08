# v0.5.0 — Node.js sürümünde ufak model (qwen3:0.6b ve benzeri) kalite turu

> **Ek (LocAi bakım notu):** Bu sürümde ayrıca PDF/Excel okuma ve Ollama zaman aşımı
> iyileştirmeleri korunmuştur: `read_file` `.pdf` (pdftotext) ve `.xlsx/.xls/.ods`
> (LibreOffice) dosyalarını doğrudan okur; sürükle-bırak ile eklenen belgeler otomatik
> metne çevrilir. Ollama ilk-yanıt süresi varsayılan 30 dakikadır ve
> `LOCAI_OLLAMA_TIMEOUT_MS` veya config `ollama_timeout` ile artırılabilir; bekleme
> sırasında terminalde geçen süre ve istem boyutu gösterilir. Ayrıntı: `INSTALL.md`.

Hedef: 0.6B-1B modellerin ajan döngüsünde en çok düştüğü yerleri kapatmak. v0.4.0'da "yalnızca
Python sürümünde" olan üç özellik Node'a taşındı, üzerine yeni olanlar eklendi. Büyük modellerin
(4B+) davranışı değişmedi; yeni davranışlar `profile.tiny` / `profile.constrained_recovery`
bayraklarına bağlı.

1. **Tiny prompt** (`profile.tiny`, ≤1.2B): ~470 token, yalnızca 7 çekirdek araç + tek örnek akış.
   git / inceleme / anlamsal arama araçları, isteğte ilgili kelime geçince o tur eklenir
   (kayıtlı tüm araçlar her zaman çalışır).
2. **Çalışma alanı özeti**: tiny modellerde ilk istekte `<workspace>` bloğu (üst dizin listesi,
   ~100 token) — "ne var?" keşif adımlarını ve uydurma dosya adlarını baştan keser.
3. **Argüman doğrulama**: eksik/boş/yanlış tipli zorunlu parametre varsa araç ÇALIŞTIRILMAZ ve
   kullanıcıya onay SORULMAZ; modele kullanım + örnek `<tool_call>` döner.
4. **Hataya özel yönlendirme**: var olmayan araçta "şunu mu demek istedin + gerçek araç listesi",
   kırık JSON'da nedene göre ipucu (gerçek satır sonu → `\n`, kaçırılmamış tırnak).
5. **JSON-şemalı kısıtlı kurtarma** (`profile.constrained_recovery`, ≤2.5B, yalnızca gerçek
   Ollama): ayrıştırılamayan çağrıda aynı bağlam Ollama `format` şemasıyla (araç adı `enum`,
   parametre tipleri, zorunlu alanlar) bir kez yeniden çözülür; başarılıysa history'deki bozuk
   metin temiz çağrıyla değişir. Başarısızsa eski "düzeltme iste" yoluna düşer.
6. **Bağlam sıkıştırma**: bütçe aşılınca mesaj atmadan ÖNCE eski `read_file` çıktıları, modelin
   yazdığı büyük `write_file` gövdeleri ve eklenmiş dosyalar kısa notlara çevrilir
   (`run_shell` çıktısında son kısım korunur). Girdi mesajları değiştirilmez.
7. **`edit_file` boşluk toleransı**: birebir eşleşme yoksa satırlar baş/son boşluktan arındırılıp
   karşılaştırılır; TEK eşleşme varsa uygulanır ve dosyadaki gerçek girinti korunur
   (belirsizse değiştirmez). Ufak modellerin en sık `edit_file` hatası budur.
8. **Otomatik sözdizimi kontrolü**: `write_file`/`edit_file` başarılı olunca `.json` (JSON.parse),
   `.js/.mjs/.cjs` (`node --check`), `.py` (`ast.parse`) kontrol edilir — kod ÇALIŞTIRILMAZ —
   ve sonuç araç çıktısına eklenir. `config.auto_verify = false` ile kapatılır.
9. **Hata/başarı ayrımlı sonuç notu**: başarısız adımda ("Error", sözdizimi hatası, sıfırdan farklı
   çıkış kodu) "görevi bitir" yerine "hatayı oku, düzelt, tekrar dene" denir; üst üste 3 hatada
   "tahmin etme, önce list_dir/read_file" uyarısı eklenir.
10. **Ollama istemcisi**: `keep_alive: 30m` (adımlar arası model yeniden yükleme maliyeti yok),
    `format` desteği, modelin `think` alanını reddetmesi (HTTP 400) durumunda alanı çıkarıp
    bir kez yeniden deneme.
11. **Örnekleme**: küçük profillerde `repeat_penalty` 1.15-1.2 → 1.1. JSON/kodda tırnak, virgül,
    süslü parantez sürekli tekrar eder; yüksek tekrar cezası bunları bozabiliyordu. Döngüleri
    zaten `RepetitionLoopGuard` yakalıyor. (Gerçek modelle A/B test edilmedi; `modelProfiles.js`
    içinden tek satırla geri alınabilir.)

Testler: 22 yeni test (`smallModelV05.test.js`, `ollamaClientV05.test.js`; sahte Ollama HTTP
sunucusu dahil). Toplam 61, hepsi geçiyor.

---

# v0.4.0 — ufak modeller (qwen3:0.6b / 1.7b ve benzeri) için güvenilirlik turu

Hedef: 0.6B-2B modellerde en sık görülen üç hata sınıfını (yanlış/uydurma araç ve
parametre adı, bağlamın dolması, bozuk JSON) kaynağında azaltmak. Büyük modellerin
(4B+ / standard prompt) davranışı değişmedi.

1. **Araç adı / parametre onarımı** (`agent/repair.py`, parser'a bağlı): `create_file` →
   `write_file`, `readfile` → `read_file`, `file_path`/`filename` → `path`, `text`/`code` →
   `content`, `"3"` → `3`. Eskiden bu çağrılar sessizce atılıp "bozuk çağrı" turu harcatıyordu.
   Düz metindeki `run(x)` gibi ifadeler yanlışlıkla araç sayılmasın diye yalnızca
   etiketli/JSON stratejilerinde takma ad çözümleniyor.
2. **Anlaşılır hata mesajları**: doğrulama hatasında eksik parametre + doğru kullanım +
   örnek `<tool_call>`; bilinmeyen araçta "şunu mu demek istedin" önerisi; `edit_file`
   eşleşme bulamayınca dosyadaki **en yakın satırlar** gösteriliyor.
3. **Tiny prompt** (`profile.tiny`): ~1230 → ~570 token. Prompt'ta yalnızca çekirdek 7 araç
   var; excel/pdf/git/inceleme araçları, kullanıcı isteğinde ilgili anahtar kelime geçince
   eklenir (kayıtlı tüm araçlar her zaman çalışır). Araç sonucu hatırlatması kısaltıldı.
4. **Bağlam sıkıştırma** (`agent/context.py`): bütçe aşılırsa konuşmayı atmadan önce eski
   `read_file` çıktıları ve modelin eski `write_file` içerikleri özetleniyor (girdi
   değiştirilmez). `run_shell` çıktısında baş + SON kısım korunur (hata genelde sondadır).
5. **JSON-şemalı kısıtlı kurtarma**: bozuk araç çağrısında (tiny profiller, Ollama) aynı
   konuşma Ollama `format` şemasıyla bir kez yeniden çözümleniyor; başarılırsa history'deki
   bozuk metin temiz çağrıyla değiştirilir.
6. **Örnekleme sınırları**: küçük profillere `num_predict` (3072-4096, dosya yazımını
   kesmeyecek kadar geniş), `top_k=20`, `top_p=0.8`.
7. **Node.js sürümü**: araç/parametre onarımı, kuyruk koruyan kırpma, `edit_file` ipucu ve
   örnekleme ayarları taşındı. (Tiny prompt, bağlam sıkıştırma ve kısıtlı kurtarma v0.5.0'da
   Node'a da eklendi — yukarıya bakın.)

Testler: Python 26 yeni test (`tests/test_small_model_v04.py`, sahte Ollama ile uçtan uca
döngü dahil), Node 7 yeni test (`nodejs/tests/smallModelV04.test.js`).

---

# qwen3 (0.6b / 1.7b / 4b ve benzeri ufak modeller) için yapılan değişiklikler

Bu sürüm, mevcut `lokal-ajan` kod tabanı üzerine, **çok küçük Ollama modellerinde
(0.6B-4B parametre)** tool-calling'i güvenilir hale getirmeye odaklanan bir
geliştirme turudur. Kod tabanı zaten sağlam bir iskelete sahipti (toleranslı
parser, sandbox, onay akışı); eklenenler özellikle qwen3 ailesinin gerçek
davranışına göre ince ayar.

## 1. Qwen3'ün `<think>...</think>` bloğu artık sorun çıkarmıyor
Qwen3, varsayılan olarak her yanıtın başına bir "hybrid thinking" bloğu
ekliyor. Bu, eski parser'da hem tool-call ayrıştırmasını (düşünme içindeki
sahte bir JSON'u yanlışlıkla tool-call sanma riski), hem de dar context
pencerelerini (thinking metni asıl cevaptan çok daha uzun olabiliyor) tehdit
ediyordu.

- `agent/thinking.py` (yeni): hem tam bir string üzerinde
  (`strip_thinking`), hem de canlı streaming üzerinde, etiketler chunk
  sınırlarına bölünse bile (`filter_thinking_stream`) `<think>` bloklarını
  temizler.
- `llm/ollama_client.chat_stream(..., think=False)`: Ollama'nın kendi
  `think` API alanını da kullanarak, destekleyen modellerde thinking'i
  kaynağında kapatmayı dener (model desteklemiyorsa alanı çıkarıp sessizce
  tekrar dener).
- Bu iki katman birlikte: hem hız kazandırıyor (thinking token'ları
  üretilmiyor), hem de tool-call ayrıştırmasını ve context bütçesini thinking
  metninden tamamen izole ediyor.

## 2. Tool-call formatı Qwen'in **kendi eğitildiği** formatla değiştirildi
Eski prompt `{"tool": "...", "args": {...}}` gibi özel bir şema kullanıyordu.
Qwen ailesi (2.5 ve 3) resmi olarak `<tool_call>{"name": ..., "arguments":
{...}}</tool_call>` formatıyla fine-tune edilmiş durumda. Prompt artık bu
formatı örnek gösteriyor -- modelin daha önce hiç görmediği bir şema yerine,
eğitim dağılımıyla birebir örtüşen bir kalıp istiyoruz. Parser zaten her iki
formatı da (`tool`/`args` ve `name`/`arguments`) destekliyordu, o yüzden
diğer model aileleri (llama, gemma vb.) için geriye dönük uyumluluk korundu.

## 3. Model profilleri (`llm/model_profiles.py`) genişletildi
- `qwen3:0.6b`, `qwen3:1.7b`, `qwen3:4b`, `qwen3:8b/14b/32b` ve genel bir
  `qwen3` fallback'i eklendi (num_ctx, temperature, prompt_level,
  max_tool_output, repeat_penalty, thinking kontrolü, parse retry limiti).
- Kullanıcının bahsettiği "qwen3.5:0.8b" gibi henüz tam olarak bilinmeyen /
  standart olmayan bir isimlendirme için bile: model adı listede yoksa,
  isimden parametre büyüklüğü (ör. "0.8b") regex ile çıkarılıp **boyuta göre
  otomatik, makul bir profil** üretiliyor (`_size_based_profile`). Yani
  yarın çıkacak yeni bir qwen3 varyantı için de elle profil eklemeye gerek
  kalmıyor.
- Yeni alanlar: `supports_think_control`, `disable_thinking`,
  `repeat_penalty` (küçük modellerde tekrar/loop eğilimini azaltır),
  `parse_retry_limit`.

## 4. Prompt boyutu küçültüldü (`agent/prompt.py`)
Eskiden sistem promptuna her tool'un ham `model_json_schema()` çıktısı
(`$defs`, `title`, `type: object`, `required: [...]`) gömülüyordu -- tool
başına 100-200+ token. 0.6B-4B gibi modellerde bu, context'in büyük kısmını
işgal edip modelin talimatı unutmasına yol açıyor. Artık
`format_tools_compact()` ile tek satırlık, ör.
`write_file(path:string, content:string): Creates a new file...` formatı
kullanılıyor (~10-15 token/tool).

## 5. Gerçek context/history kırpma (`agent/context.py`)
Eskiden `prepare_context` hiçbir şey yapmıyordu (TODO yorumu vardı). Artık
karakter-bütçesi tabanlı bir sliding-window uyguluyor: sistem promptu her
zaman korunuyor, geri kalan mesajlar en yeniden en eskiye doğru bütçeye
sığana kadar tutuluyor; sığmayanlar atılıp yerine kısa bir bilgi notu
ekleniyor. (Küçük modellerle ek bir LLM-özetleme çağrısı riskli/güvenilmez
olacağından bilinçli olarak tercih edilmedi.)

## 6. Agent döngüsü (`agent/loop.py`)
- Streaming, `filter_thinking_stream` üzerinden geçiyor; hem ekrana basılan
  hem history'ye kaydedilen metin zaten temizlenmiş oluyor.
- `options`'a `repeat_penalty` eklendi; `think` alanı profile göre
  API'ye gönderiliyor.
- **Boş yanıt kurtarma**: model her şeyi `<think>` içinde bırakıp görünür
  hiçbir şey üretmezse (küçük modellerde sık görülür), sessizce turu
  bitirmek yerine kısa bir düzeltme mesajıyla (profile göre 2-3 kez)
  yeniden deniyor.
- `OllamaConnectionError` ile Ollama kapalıyken/erişilemezken anlaşılır bir
  hata mesajı.

## 7. Diğer küçük iyileştirmeler
- `config.py`: `~/.config/lokal-ajan/config.toml` artık gerçekten okunuyor
  (plan.md'de vardı ama uygulanmamıştı); varsayılan model `qwen3:1.7b`
  yapıldı.
- `safety/confirm.py`: bilinen yıkıcı `run_shell` komut kalıpları (rm -rf /,
  mkfs, fork bomb, `curl | sh`, vb.) onay ekranında ekstra kırmızı bir
  uyarıyla vurgulanıyor.
- Eksik olan `README.md` eklendi (pyproject.toml onu referans alıyordu).
- `tests/test_qwen3_optimizations.py`: yukarıdaki tüm davranışlar için 20
  yeni birim testi (toplam 34 test, hepsi geçiyor).

## 8. v0.3.5 — Dayanıklılık, Güvenlik ve Mimari İyileştirmeleri

Bu turda, uygulamanın uzun süreli oturumlarda stabilitesini artırmak ve güvenlik katmanını sıkılaştırmak için aşağıdaki geliştirmeler yapıldı:

1. **Derinlemesine Savunma (Defense-in-Depth Sandbox):**
   * Dosya ve Git araçlarının (`read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `git_status`, `git_diff`) içine doğrudan `workdir` ve `get_safe_path` entegrasyonu sağlandı.
   * Araçlar doğrudan çağrılsalar bile çalışma alanı dışındaki dosyalara erişim kökten engellendi.

2. **Bulut API Dayanıklılığı (Retry & Exponential Backoff):**
   * Tüm bulut sağlayıcı istemcilerine (Groq, OpenRouter, NineRouter, Nvidia) bağlantı kopmalarına (`ConnectError`) ve sunucu/hız sınırı hatalarına (`429 Too Many Requests`, `500`, `502`, `503`, `504`) karşı 3 aşamalı üstel bekleme (`time.sleep(2 ** attempt)`) mekanizması eklendi.
   * `max_tokens` için sabit 4096 sınırı kaldırılarak modelin gerçek `num_ctx` değeri iletildi.

3. **Bellek Güvenliği ve Hafıza Budama (ChatHistory Pruning):**
   * `ChatHistory` sınıfına sınır (`max_size=500`) ve otomatik kaydırmalı budama mantığı eklendi.
   * Oturum çok uzun sürse dahi en baştaki kritik `system_prompt` daima korunur; eskiyen mesajlar sırayla tahliye edilerek RAM sızıntısı önlendi.

4. **Parser ve XML Yanlış Pozitif Koruması:**
   * XML/HTML biçimli araç ayrıştırıcı fonksiyonu (`_try_parse_xml_tool_call`), geçerli araç listesi (`valid_names`) ile sıkılaştırıldı; modelin ürettiği standart HTML etiketlerinin yanlışlıkla araç sanılması engellendi.
   * `extract_all_tool_calls` içindeki kapalı ve açık etiket ayrıştırma mantığı birleştirilerek kod tekrarı giderildi ve Markdown kod bloğu çıktısı veren modellerle uyumluluğu artırıldı.

5. **Döngü ve Araç Mantığı İyileştirmeleri:**
   * `_write_multiple` sonrasında döngünün erkenden sonlandırılması engellendi; modelin dosya yazdıktan sonra test çalıştırma veya özetleme yapabilmesi sağlandı.
   * Çakışan tekrar ve döngü kontrolleri tek bir akıllı `step_executed_calls` mekanizmasında sadeleştirildi.
   * İşçi model özet notu (`_worker_note`) üst limiti 2000'den 8000 karaktere çıkarıldı.
   * `RunShellTool` için yapılandırılabilir zaman aşımı (`shell_timeout`) eklendi.
   * `load_config()`, `state.json` ile senkronize çalışarak interaktif menüde seçilen modeli hatırlar hale getirildi.

## 9. v0.3.6 — Döngü Koruması, Windows PowerShell Base64 & Kararlılık

Bu sürümde, ajanın görev bitiminde gereksiz kod döngülerine girmesini engelleyen kritik düzeltmeler ve çoklu platform kararlılık iyileştirmeleri yapıldı:

1. **Özet Kod Döngüsü Koruması (Regurgitation / Loop Prevention):**
   * Küçük modellerin (Qwen 2B/3.8B vb.) görev tamamlandığında özet veya rapor amaçlı çıktıladığı Markdown kod blokları (` ```html ... ``` `) parser tarafından yanlışlıkla yeni bir `write_file` talebi olarak algılanıyordu.
   * `_ALREADY_DONE_PATTERN` filtresi genişletilerek `extract_all_tool_calls` ve `extract_tool_call` içine yerleştirildi; tamamlama başlığı/özeti altındaki kod blokları araç çağrısı olarak yorumlanmaz.
   * Döngü içi araç geri bildirimi ve sistem prompt kuralları (Minimal, Standart, Ponytail) güncellenerek modelin görev tamamlandığında kod dökmesi yasaklandı; yalnızca 1 kısa doğrulama cümlesi söyleyip durması sağlandı.

2. **Windows PowerShell Güvenliği (`-EncodedCommand`):**
   * Windows ortamında PowerShell komutları `UTF-16LE` Base64 kodlaması ile `-EncodedCommand` üzerinden çalıştırılmaya başlandı. Çok satırlı ifadeler, boru hatları (`|`), tırnaklar ve özel karakterler Windows'ta kabuk bozulması olmadan güvenle yürütülür.

3. **Uzun Oturum Bellek Uyarısı:**
   * Oturum geçmişi 40 mesajı aştığında bellek şişmesini ve token aşımını önlemek amacıyla tek seferlik kullanıcı bilgilendirme ipucu eklendi.

4. **Kod Temizliği & Testler:**
   * Kullanılmayan `_repeat_count` ölü kodu temizlendi.
   * Test dosya isimlendirmesi güncellendi (`test_groq_profiles.py`) ve Markdown tamamlama özetini doğrulayan birim test eklendi.



## 10. v0.3.7 — v0.3.7: Döngü Koruması, Windows PowerShell Base64 & Kararlılık

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 11. v0.3.8 — v0.3.8: Döngü Koruması, Windows PowerShell Base64 & Kararlılık

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 12. v0.3.9 — v0.3.9:  Döngü Koruması, Windows PowerShell Base64 & Kararlılık

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 13. v0.3.10 — release: v0.3.10 - loop protection, windows powershell base64 and stability improvements

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 14. v0.3.11 — release: v0.3.11 - v0.3.10 - loop protection, windows powershell base64 and stability improvements

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 15. v0.3.12 — release: v0.3.12 - fix: LLM parser robust optimizations and OpenRouter stream handling

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.

## 16. v0.3.13 — release: v0.3.13 - feat: office tools (read/write Excel & PDF) and binary file recovery hints

- **Excel ve PDF Araçları Eklendi:**
  - `read_excel`: Excel tablolarını (.xlsx) okuyup Markdown formatında ajana sunar.
  - `write_excel`: JSON verisini (.xlsx) formatında tablo olarak kaydeder.
  - `read_pdf`: PDF belgelerinden metin çıkarır.
  - `write_pdf`: Ajanın ürettiği metinlerden standart PDF oluşturur.
- **Akıllı Hata & Yönlendirme Koruması:**
  - Küçük modellerin PDF ve Excel dosyalarını yanlışlıkla düz metin okuma aracı olan `read_file` ile açmaya çalışıp `utf-8` hatası alması engellendi.
  - İlgili araca yönlendirici rehber hata mesajları (`Please use 'read_pdf' / 'read_excel' instead`) eklendi.
- **Kapsamlı Test Kapsamı:** Yeni ofis araçları ve güvenlik kontrolleri için birim testler eklendi.



## 17. v0.3.14 — release: v0.3.14 - feat: style & formula preserving excel tools (append_excel & edit_excel_cells)

- **Stil & Formül Korumalı Excel Düzenleme:**
  - `append_excel`: Var olan bir Excel dosyasının renk, font, kenarlık ve formüllerini bozmadan en sona yeni satırlar ekler; önceki satırın stilini otomatik olarak yeni satırlara kopyalar (`copy_style`).
  - `edit_excel_cells`: Tablonun genel yapısına dokunmadan sadece belirli koordinatlardaki hücreleri (örn: `B5`, `C10`) yeni değer veya formüllerle günceller.
- **Kapsamlı Test Kapsamı:** Stil kopyalama ve formül koruma doğrulamaları birim testlere eklendi.



## 18. v0.3.15 — release: v0.3.15 - v0.3.14 - feat: style and formula preserving excel tools (append_excel and edit_excel_cells)

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 19. v0.3.16 — release: v0.3.16  feat: style and formula preserving excel tools (append_excel and edit_excel_cells)

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.



## 20. v0.3.17 — release: v0.3.17 - v0.3.16 feat: style and formula preserving excel tools (append_excel and edit_excel_cells)

- Bu sürümde genel hata düzeltmeleri ve kararlılık iyileştirmeleri yapıldı.

## Hızlı doğrulama
```bash
pip install -e .
pytest tests/ -v
ollama pull qwen3:0.6b
lokal-ajan --model qwen3:0.6b --workdir /tmp/deneme
```

