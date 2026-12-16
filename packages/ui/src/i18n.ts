import { useSyncExternalStore } from 'react';
import { lsGet, lsSet } from './storage';

export type Lang = 'en' | 'ar' | 'de' | 'es' | 'hi' | 'in' | 'pt';

export const LANGS: Array<{ id: Lang; label: string; rtl?: boolean }> = [
  { id: 'en', label: 'English' },
  { id: 'ar', label: 'العربية', rtl: true },
  { id: 'de', label: 'Deutsch' },
  { id: 'es', label: 'Español' },
  { id: 'hi', label: 'हिन्दी' },
  { id: 'in', label: 'Bahasa Indonesia' },
  { id: 'pt', label: 'Português' }
];

type Dict = Record<string, string>;
const IS_BYO_SOURCES = import.meta.env.VITE_BYO_SOURCES === '1';
const DICT_LANGS: Lang[] = ['en', 'de', 'es', 'pt', 'in', 'hi', 'ar'];
const TXT_LANGS: Lang[] = ['de', 'es', 'pt', 'in', 'hi', 'ar'];

// [key, en, de, es, pt, in, hi, ar]
const KEY_ROWS: Array<[string, string, string, string, string, string, string, string]> = [
  ["common.clear", "Clear", "Zuruecksetzen", "Quitar", "Limpar", "Hapus", "हटाएँ", "إزالة"],
  ["dl.queued", "queued", "in Warteschlange", "en cola", "em fila", "dalam antrean", "कतार में", "في الانتظار"],
  ["dl.paused", "paused", "pausiert", "en pausa", "em pausa", "dijeda", "रुका हुआ", "متوقف مؤقتًا"],
  ["dl.done", "done", "fertig", "terminado", "concluido", "selesai", "पूरा", "تم"],
  ["dl.error", "failed", "fehlgeschlagen", "fallido", "falhou", "gagal", "विफल", "فشل"],
  ["set.checkChannels", "Check channels now", "Sender jetzt pruefen", "Comprobar canales ahora", "Verificar canais agora", "Periksa saluran sekarang", "अभी चैनल जाँचें", "افحص القنوات الآن"],
  ["set.refreshIptv", "Refresh IPTV channels", "IPTV-Sender aktualisieren", "Actualizar canales IPTV", "Atualizar canais IPTV", "Segarkan saluran IPTV", "IPTV चैनल ताज़ा करें", "تحديث قنوات IPTV"],
  ["set.openIptv", "Open the IPTV tab", "IPTV-Tab oeffnen", "Abrir la pestana IPTV", "Abrir o separador IPTV", "Buka tab IPTV", "IPTV टैब खोलें", "فتح تبويب IPTV"],
  ["set.openDownloads", "Open Downloads", "Downloads oeffnen", "Abrir Descargas", "Abrir Transferencias", "Buka Unduhan", "Downloads खोलें", "فتح التنزيلات"],
  ["common.search", "Search", "Suchen", "Buscar", "Procurar", "Cari", "खोजें", "بحث"],
  ["common.pause", "Pause", "Pause", "Pausar", "Pausar", "Jeda", "रोकें", "إيقاف مؤقت"],
  ["common.resume", "Resume", "Fortsetzen", "Reanudar", "Retomar", "Lanjutkan", "फिर शुरू", "استئناف"],
  ["pl.noEpisodes", "No episode list for this title", "Keine Folgenliste fuer diesen Titel", "Sin lista de episodios para este titulo", "Sem lista de episodios para este titulo", "Tidak ada daftar episode untuk judul ini", "इस शीर्षक के लिए एपिसोड सूची नहीं", "لا قائمة حلقات لهذا العنوان"],
  ["pl.otherScreens", "Other easyPLAY screens", "Andere easyPLAY-Bildschirme", "Otras pantallas de easyPLAY", "Outros ecras do easyPLAY", "Layar easyPLAY lain", "अन्य easyPLAY स्क्रीन", "شاشات easyPLAY أخرى"],
  ["pl.noServers", "The page listed no servers", "Die Seite nannte keine Server", "La pagina no indico servidores", "A pagina nao indicou servidores", "Halaman tidak mencantumkan server", "पेज ने कोई सर्वर नहीं बताया", "الصفحة لم تذكر خوادم"],
  ["pl.singleQuality", "Single quality stream", "Nur eine Qualitaet", "Una sola calidad", "Apenas uma qualidade", "Hanya satu kualitas", "केवल एक गुणवत्ता", "جودة واحدة فقط"],
  ["pl.noAudio", "No alternate audio tracks", "Keine weiteren Tonspuren", "Sin pistas de audio alternativas", "Sem faixas de audio alternativas", "Tidak ada audio alternatif", "कोई वैकल्पिक ऑडियो नहीं", "لا مسارات صوت بديلة"],
  ["pl.osHint", "Search OpenSubtitles (needs an API key in Settings)", "OpenSubtitles durchsuchen (API-Schluessel in den Einstellungen)", "Buscar en OpenSubtitles (necesita clave API en Ajustes)", "Procurar no OpenSubtitles (precisa de chave API nas Definicoes)", "Cari di OpenSubtitles (perlu kunci API di Pengaturan)", "OpenSubtitles में खोजें (सेटिंग्स में API कुंजी चाहिए)", "ابحث في OpenSubtitles (يحتاج مفتاح API في الإعدادات)"],
  ["pl.subHint", "Position: + moves them up. Timing: + shows them later. Saved for every video.", "Position: + schiebt sie hoch. Timing: + zeigt sie spaeter. Fuer jedes Video gespeichert.", "Posicion: + los sube. Tiempo: + los muestra mas tarde. Se guarda para cada video.", "Posicao: + sobe-as. Tempo: + mostra-as mais tarde. Guardado para cada video.", "Posisi: + menaikkannya. Waktu: + menampilkannya lebih lambat. Disimpan per video.", "स्थिति: + ऊपर ले जाता है। समय: + बाद में दिखाता है। हर वीडियो के लिए सहेजा।", "الموضع: + يرفعها. التوقيت: + يعرضها لاحقًا. يُحفظ لكل فيديو."],
  ["pl.color", "Color", "Farbe", "Color", "Cor", "Warna", "रंग", "اللون"],
  ["pl.tuning", "Picture and sound tuning - saved on this device", "Bild- und Tonabstimmung - auf diesem Geraet gespeichert", "Ajuste de imagen y sonido: guardado en este dispositivo", "Ajuste de imagem e som - guardado neste dispositivo", "Penyetelan gambar dan suara - disimpan di perangkat ini", "चित्र और ध्वनि ट्यूनिंग - इस डिवाइस पर सहेजी", "ضبط الصورة والصوت - يُحفظ على هذا الجهاز"],
  ["pl.contrast", "Contrast", "Kontrast", "Contraste", "Contraste", "Kontras", "कंट्रास्ट", "التباين"],
  ["pl.saturation", "Saturation", "Saettigung", "Saturacion", "Saturacao", "Saturasi", "संतृप्ति", "التشبع"],
  ["pl.hue", "Hue", "Farbton", "Tono", "Matiz", "Rona", "ह्यू", "تدرّج اللون"],
  ["pl.boost", "Volume boost", "Lautstaerke-Anhebung", "Refuerzo de volumen", "Reforco de volume", "Penguatan volume", "वॉल्यूम बूस्ट", "تعزيز الصوت"],
  ["pl.casting", "Casting to", "Sende an", "Enviando a", "A enviar para", "Mengirim ke", "भेज रहे हैं", "يتم الإرسال إلى"],
  ["pl.castFail", "Cast failed", "Senden fehlgeschlagen", "No se pudo enviar", "Falha ao enviar", "Gagal mengirim", "भेजना विफल", "فشل الإرسال"],
  ["pl.dlStarted", "Download started - see Downloads", "Download gestartet - siehe Downloads", "Descarga iniciada: mira Descargas", "Transferencia iniciada - ve Transferencias", "Unduhan dimulai - lihat Unduhan", "डाउनलोड शुरू - Downloads देखें", "بدأ التنزيل - انظر التنزيلات"],
  ["pl.noIntro", "No series context for intro markers", "Kein Serienkontext fuer Intro-Marker", "Sin contexto de serie para los marcadores", "Sem contexto de serie para os marcadores", "Tidak ada konteks seri untuk penanda intro", "इंट्रो मार्कर के लिए सीरीज़ संदर्भ नहीं", "لا سياق للمسلسل لعلامات المقدمة"],
  ["pl.upNext", "Up next", "Als Naechstes", "A continuacion", "A seguir", "Berikutnya", "आगे", "التالي"],
  ["pl.resumed", "Resumed from", "Fortgesetzt ab", "Reanudado en", "Retomado em", "Dilanjutkan dari", "यहाँ से फिर शुरू", "تم الاستئناف من"],
  ["pl.newServer", "New server - playing", "Neuer Server - laeuft", "Nuevo servidor: reproduciendo", "Novo servidor - a reproduzir", "Server baru - memutar", "नया सर्वर - चल रहा है", "خادم جديد - يعمل"],
  ["pl.introSkipped", "Intro skipped", "Intro uebersprungen", "Intro saltada", "Intro saltada", "Intro dilewati", "इंट्रो छोड़ दिया", "تم تخطي المقدمة"],
  ["pl.marked", "Marked as watched", "Als gesehen markiert", "Marcado como visto", "Marcado como visto", "Ditandai sudah ditonton", "देखा गया चिह्नित", "تم وضع علامة مشاهدة"],
  ["pl.pickSub", "Pick a subtitle file first", "Erst eine Untertiteldatei waehlen", "Elige primero un archivo de subtitulos", "Escolhe primeiro um ficheiro de legendas", "Pilih berkas subtitle dulu", "पहले सबटाइटल फ़ाइल चुनें", "اختر ملف ترجمة أولًا"],
  ["pl.syncFail", "Could not line the subtitles up - try Timing in Subtitle settings", "Ausrichtung fehlgeschlagen - Timing in den Untertiteleinstellungen", "No se pudo ajustar: prueba Timing en los ajustes de subtitulos", "Nao foi possivel alinhar - ve Timing nas definicoes de legendas", "Gagal menyelaraskan - coba Timing di pengaturan subtitle", "मिलान नहीं हुआ - सबटाइटल सेटिंग्स में Timing देखें", "تعذر الضبط - جرّب التوقيت في إعدادات الترجمة"],
  ["pl.synced", "Subtitles synced", "Untertitel ausgerichtet", "Subtitulos ajustados", "Legendas alinhadas", "Subtitle diselaraskan", "सबटाइटल मिलाए गए", "تمت مزامنة الترجمة"],
  ["pl.brightness", "Brightness", "Helligkeit", "Brillo", "Brilho", "Kecerahan", "चमक", "السطوع"],
  ["pl.waiting", "Waiting for", "Warte auf", "Esperando a", "A espera de", "Menunggu", "प्रतीक्षा", "في انتظار"],
  ["pl.accept", "to accept…", "zum Annehmen…", "para aceptar…", "para aceitar…", "untuk menerima…", "के स्वीकार करने की…", "للقبول…"],
  ["pl.subs", "Subtitles", "Untertitel", "Subtitulos", "Legendas", "Subtitle", "सबटाइटल", "الترجمة"],
  ["pl.switching", "Switching to", "Wechsle zu", "Cambiando a", "A mudar para", "Berganti ke", "बदल रहे हैं", "التبديل إلى"],
  ["pl.needBrowser", "Server switching needs the site browser", "Serverwechsel braucht den Seitenbrowser", "Cambiar de servidor necesita el navegador del sitio", "Mudar de servidor precisa do navegador do site", "Ganti server butuh peramban situs", "सर्वर बदलने के लिए साइट ब्राउज़र चाहिए", "تبديل الخادم يحتاج متصفح الموقع"],
  ["title.episodes", "Episodes", "Folgen", "Episodios", "Episódios", "Episode", "एपिसोड", "الحلقات"],
  ["title.watchOn", "Watch on", "Ansehen auf", "Ver en", "Ver em", "Tonton di", "यहाँ देखें", "شاهد على"],
  ["title.moreLikeThis", "More like this", "Aehnliches", "Parecidos", "Parecidos", "Mirip ini", "ऐसे और", "مشابه"],
  ["title.trailer", "Trailer", "Trailer", "Trailer", "Trailer", "Trailer", "ट्रेलर", "الإعلان"],
  ["player.speed", "Speed", "Geschwindigkeit", "Velocidad", "Velocidade", "Kecepatan", "गति", "السرعة"],
  ["player.searchSubs", "Search subtitles", "Untertitel suchen", "Buscar subtitulos", "Procurar legendas", "Cari subtitle", "सबटाइटल खोजें", "ابحث عن ترجمة"],
  ["iptv.intro", "M3U playlists, Xtream Codes and Stalker portals. Channels are checked in the background; offline ones stay out of the lists until you bring them back.", "M3U-Listen, Xtream Codes und Stalker-Portale. Sender werden im Hintergrund geprueft; offline Sender bleiben draussen, bis du sie zurueckholst.", "Listas M3U, Xtream Codes y portales Stalker. Los canales se comprueban en segundo plano; los caidos quedan fuera hasta que los recuperes.", "Listas M3U, Xtream Codes e portais Stalker. Os canais sao verificados em segundo plano; os offline ficam de fora ate os recuperares.", "Daftar M3U, Xtream Codes, dan portal Stalker. Saluran diperiksa di latar belakang; yang mati tidak muncul sampai Anda memulihkannya.", "M3U सूचियाँ, Xtream Codes और Stalker पोर्टल। चैनल पृष्ठभूमि में जाँचे जाते हैं; बंद चैनल तब तक सूची से बाहर रहते हैं जब तक आप उन्हें वापस न लाएँ।", "قوائم M3U و Xtream Codes وبوابات Stalker. تُفحص القنوات في الخلفية؛ والمتعطلة تبقى خارج القوائم حتى تعيدها."],
  ["dl.intro", "HLS and DASH streams are saved as MP4. Files land in the server data folder (downloads/). Downloads keep going while you watch something else.", "HLS- und DASH-Streams werden als MP4 gespeichert, im Datenordner des Servers (downloads/). Downloads laufen weiter, waehrend du etwas anderes siehst.", "Los flujos HLS y DASH se guardan como MP4, en la carpeta de datos del servidor (downloads/). Las descargas siguen mientras ves otra cosa.", "Os fluxos HLS e DASH sao guardados como MP4, na pasta de dados do servidor (downloads/). As transferencias continuam enquanto vês outra coisa.", "Stream HLS dan DASH disimpan sebagai MP4, di folder data server (downloads/). Unduhan tetap jalan saat Anda menonton hal lain.", "HLS और DASH स्ट्रीम MP4 के रूप में सर्वर के डेटा फ़ोल्डर (downloads/) में सहेजी जाती हैं। कुछ और देखते समय भी डाउनलोड चलते रहते हैं।", "تُحفظ تدفقات HLS و DASH بصيغة MP4 في مجلد بيانات الخادم (downloads/). تستمر التنزيلات أثناء مشاهدة شيء آخر."],
  ["dl.noFfmpeg", "ffmpeg is not installed, so HLS keeps its .ts", "ffmpeg fehlt, HLS bleibt .ts", "falta ffmpeg, HLS se queda en .ts", "falta o ffmpeg, o HLS fica em .ts", "ffmpeg tidak ada, HLS tetap .ts", "ffmpeg नहीं है, HLS .ts ही रहेगा", "ffmpeg غير مثبت، سيبقى HLS بصيغة .ts"],
  ["desc.sources", "Where sites, channels and title links come from", "Woher Seiten, Sender und Titellinks kommen", "De donde vienen sitios, canales y enlaces", "De onde vêm sites, canais e links", "Dari mana situs, saluran, dan tautan datang", "साइटें, चैनल और लिंक कहाँ से आते हैं", "من أين تأتي المواقع والقنوات والروابط"],
  ["desc.browser", "Smooth video, ad blocking and the sites you exempted", "Ruhiges Video, Werbeblocker und Ausnahmen", "Video fluido, bloqueo de anuncios y excepciones", "Vídeo fluido, bloqueio de anúncios e exceções", "Video mulus, blokir iklan, dan pengecualian", "स्मूद वीडियो, विज्ञापन ब्लॉक और अपवाद", "فيديو سلس وحجب الإعلانات والاستثناءات"],
  ["desc.country", "Your country first on Home", "Dein Land zuerst auf der Startseite", "Tu pais primero en Inicio", "O teu país primeiro no Início", "Negara Anda lebih dulu di Beranda", "होम पर पहले आपका देश", "بلدك أولًا في الرئيسية"],
  ["desc.connection", "Proxy, WARP and the server address", "Proxy, WARP und die Serveradresse", "Proxy, WARP y la direccion del servidor", "Proxy, WARP e o endereço do servidor", "Proxy, WARP, dan alamat server", "प्रॉक्सी, WARP और सर्वर पता", "الوكيل و WARP وعنوان الخادم"],
  ["desc.player", "Intro skipping, subtitles, quality and resume", "Intro ueberspringen, Untertitel, Qualitaet", "Saltar intro, subtitulos, calidad y reanudar", "Saltar intro, legendas, qualidade e retomar", "Lewati intro, subtitle, kualitas, lanjutkan", "इंट्रो छोड़ें, सबटाइटल, गुणवत्ता, फिर शुरू", "تخطي المقدمة والترجمة والجودة والمتابعة"],
  ["desc.iptv", "M3U, Xtream Codes and Stalker portals", "M3U, Xtream Codes und Stalker-Portale", "M3U, Xtream Codes y portales Stalker", "M3U, Xtream Codes e portais Stalker", "M3U, Xtream Codes, dan portal Stalker", "M3U, Xtream Codes और Stalker पोर्टल", "M3U و Xtream Codes وبوابات Stalker"],
  ["desc.downloads", "Where downloads go and how many parts at once", "Zielordner und gleichzeitige Teile", "Carpeta de descargas y partes a la vez", "Pasta de transferências e partes em paralelo", "Folder unduhan dan jumlah bagian sekaligus", "डाउनलोड फ़ोल्डर और एक साथ कितने हिस्से", "مجلد التنزيل وعدد الأجزاء معًا"],
  ["desc.data", "Clear what easyPLAY kept for you", "Loeschen, was easyPLAY gespeichert hat", "Borra lo que easyPLAY guardo de ti", "Apagar o que o easyPLAY guardou", "Hapus data yang disimpan easyPLAY", "easyPLAY ने जो रखा है उसे हटाएँ", "احذف ما احتفظ به easyPLAY"],
  ["desc.updates", "Ask GitHub for a newer release", "Bei GitHub nach einer neuen Version fragen", "Preguntar a GitHub por una version nueva", "Perguntar ao GitHub por uma versão nova", "Tanya GitHub untuk rilis lebih baru", "GitHub से नया संस्करण पूछें", "اسأل GitHub عن إصدار أحدث"],
  ["desc.lang", "The language of this app", "Die Sprache dieser App", "El idioma de esta app", "O idioma desta app", "Bahasa aplikasi ini", "इस ऐप की भाषा", "لغة هذا التطبيق"],
  ["first.title", "Nothing to watch from yet", "Noch nichts zum Ansehen", "Todavia no hay nada que ver", "Ainda nao ha nada para ver", "Belum ada yang bisa ditonton", "अभी देखने के लिए कुछ नहीं", "لا يوجد ما تشاهده بعد"],
  ["first.body", "easyPLAY ships with no sites and no channels - you bring them.", "easyPLAY bringt keine Seiten und keine Sender mit - die bringst du mit.", "easyPLAY no incluye sitios ni canales: los aportas tu.", "O easyPLAY nao inclui sites nem canais: trazes tu.", "easyPLAY tidak menyertakan situs atau saluran - Anda yang menambahkannya.", "easyPLAY कोई साइट या चैनल नहीं देता - वे आप जोड़ते हैं।", "لا يأتي easyPLAY بمواقع أو قنوات - أنت تضيفها."],
  ["first.sources", "Open Sources", "Quellen oeffnen", "Abrir fuentes", "Abrir fontes", "Buka sumber", "स्रोत खोलें", "فتح المصادر"],
  ["first.iptv", "Add an IPTV playlist", "IPTV-Playlist hinzufuegen", "Anadir una lista IPTV", "Adicionar uma lista IPTV", "Tambahkan daftar putar IPTV", "IPTV प्लेलिस्ट जोड़ें", "إضافة قائمة IPTV"],
  ["browse.address", "Address or search", "Adresse oder Suche", "Dirección o búsqueda", "Endereço ou pesquisa", "Alamat atau pencarian", "पता या खोज", "العنوان أو البحث"],
  ["browse.play", "Play the captured stream", "Gefundenen Stream abspielen", "Reproducir el vídeo encontrado", "Reproduzir o vídeo encontrado", "Putar stream yang ditemukan", "मिली स्ट्रीम चलाएँ", "تشغيل البث الذي تم إيجاده"],
  ["search.placeholder", "Movies, series, channels or sites…", "Filme, Serien, Sender oder Seiten…", "Películas, series, canales o sitios…", "Filmes, séries, canais ou sites…", "Film, serial, saluran, atau situs…", "फ़िल्में, सीरीज़, चैनल या साइटें…", "أفلام أو مسلسلات أو قنوات أو مواقع…"],
  ["search.channels", "Channels", "Sender", "Canales", "Canais", "Saluran", "चैनल", "القنوات"],
  ["search.sites", "Sites", "Seiten", "Sitios", "Sites", "Situs", "साइटें", "المواقع"],
  ["search.recent", "Recent", "Zuletzt", "Recientes", "Recentes", "Terbaru", "हाल की", "الأخيرة"],
  ["nav.home", "Home", "Start", "Inicio", "Início", "Beranda", "होम", "الرئيسية"],
  ["nav.movies", "Movies", "Filme", "Películas", "Filmes", "Film", "फ़िल्में", "أفلام"],
  ["nav.tv", "TV", "Serien", "Series", "Séries", "Serial", "टीवी", "مسلسلات"],
  ["nav.sports", "Sports", "Sport", "Deportes", "Desporto", "Olahraga", "खेल", "رياضة"],
  ["nav.anime", "Anime", "Anime", "Anime", "Anime", "Anime", "एनीमे", "أنيمي"],
  ["nav.iptv", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV"],
  ["nav.downloads", "Downloads", "Downloads", "Descargas", "Transferências", "Unduhan", "डाउनलोड", "التنزيلات"],
  ["nav.settings", "Settings", "Einstellungen", "Ajustes", "Definições", "Pengaturan", "सेटिंग्स", "الإعدادات"],
  ["nav.search", "Search", "Suche", "Buscar", "Pesquisar", "Cari", "खोज", "بحث"],
  ["pl.reconnecting", "Reconnecting… {n} of {max}", "Verbindung wird wiederhergestellt… {n} von {max}", "Reconectando… {n} de {max}", "A ligar novamente… {n} de {max}", "Menyambung ulang… {n} dari {max}", "फिर से जुड़ रहे हैं… {n} / {max}", "إعادة الاتصال… {n} من {max}"],
  ["pl.channelOffline", "Channel is offline", "Sender ist offline", "El canal está sin conexión", "O canal está offline", "Saluran sedang offline", "चैनल ऑफ़लाइन है", "القناة غير متصلة"],
  ["net.offlineTitle", "No connection", "Keine Verbindung", "Sin conexión", "Sem ligação", "Tidak ada koneksi", "कोई कनेक्शन नहीं", "لا يوجد اتصال"],
  ["net.offlineBody", "easyPLAY cannot reach its server. Check the connection and restart the app.", "easyPLAY erreicht seinen Server nicht. Prüfe die Verbindung und starte die App neu.", "easyPLAY no puede conectar con su servidor. Revisa la conexión y reinicia la app.", "O easyPLAY não consegue chegar ao servidor. Verifica a ligação e reinicia a app.", "easyPLAY tidak dapat menghubungi servernya. Periksa koneksi lalu mulai ulang aplikasi.", "easyPLAY अपने सर्वर तक नहीं पहुँच सकता। कनेक्शन जाँचें और ऐप को फिर से खोलें।", "لا يستطيع easyPLAY الوصول إلى الخادم. تحقق من الاتصال وأعد تشغيل التطبيق."],
  ["net.offlineRetry", "Try again", "Erneut versuchen", "Reintentar", "Tentar de novo", "Coba lagi", "फिर कोशिश करें", "حاول مجددًا"],
  ["home.continue", "Continue watching", "Weiterschauen", "Seguir viendo", "Continuar a ver", "Lanjutkan menonton", "देखना जारी रखें", "أكمل المشاهدة"],
  ["home.myList", "My list", "Meine Liste", "Mi lista", "A minha lista", "Daftar saya", "मेरी सूची", "قائمتي"],
  ["home.services", "Streaming services", "Streaming-Dienste", "Servicios de streaming", "Serviços de streaming", "Layanan streaming", "स्ट्रीमिंग सेवाएँ", "خدمات البث"],
  ["home.movies", "Movies", "Filme", "Películas", "Filmes", "Film", "फ़िल्में", "أفلام"],
  ["home.tvShows", "TV Shows", "Serien", "Series", "Séries", "Serial", "टीवी शो", "مسلسلات"],
  ["home.anime", "Anime", "Anime", "Anime", "Anime", "Anime", "एनीमे", "أنيمي"],
  ["home.favorites", "Favorites", "Favoriten", "Favoritos", "Favoritos", "Favorit", "पसंदीदा", "المفضلة"],
  ["home.more", "More", "Mehr", "Más", "Mais", "Lainnya", "और", "المزيد"],
  ["home.kids", "Kids", "Kinder", "Infantil", "Infantil", "Anak-anak", "बच्चे", "الأطفال"],
  ["common.play", "Play", "Abspielen", "Reproducir", "Reproduzir", "Putar", "चलाएँ", "تشغيل"],
  ["common.save", "Save", "Speichern", "Guardar", "Guardar", "Simpan", "सहेजें", "حفظ"],
  ["player.settings", "Settings", "Einstellungen", "Ajustes", "Definições", "Pengaturan", "सेटिंग्स", "الإعدادات"],
  ["player.quality", "Quality", "Qualität", "Calidad", "Qualidade", "Kualitas", "गुणवत्ता", "الجودة"],
  ["player.audio", "Audio / Dub", "Ton / Synchro", "Audio / Doblaje", "Áudio / Dobragem", "Audio / Dub", "ऑडियो / डब", "الصوت / الدبلجة"],
  ["player.subtitles", "Subtitles", "Untertitel", "Subtítulos", "Legendas", "Subtitle", "सबटाइटल", "الترجمة"],
  ["player.servers", "Servers", "Server", "Servidores", "Servidores", "Server", "सर्वर", "السيرفرات"],
  ["player.episodes", "Episodes", "Folgen", "Episodios", "Episódios", "Episode", "एपिसोड", "الحلقات"],
  ["player.previous", "Previous", "Zurück", "Anterior", "Anterior", "Sebelumnya", "पिछला", "السابق"],
  ["player.next", "Next", "Weiter", "Siguiente", "Seguinte", "Berikutnya", "अगला", "التالي"],
  ["player.pip", "Picture in picture", "Bild im Bild", "Imagen en imagen", "Imagem em imagem", "Gambar dalam gambar", "पिक्चर इन पिक्चर", "صورة داخل صورة"],
  ["player.fromStart", "From the start", "Von Anfang an", "Desde el principio", "Desde o início", "Dari awal", "शुरू से", "من البداية"],
  ["player.download", "Download this stream", "Diesen Stream laden", "Descargar este vídeo", "Transferir este vídeo", "Unduh stream ini", "यह स्ट्रीम डाउनलोड करें", "تنزيل هذا البث"],
  ["player.mute", "Mute", "Stumm", "Silenciar", "Silenciar", "Bisukan", "म्यूट", "كتم"],
  ["player.unmute", "Unmute", "Ton an", "Activar sonido", "Ligar som", "Nyalakan suara", "आवाज़ चालू", "إلغاء الكتم"],
  ["player.fullscreen", "Fullscreen", "Vollbild", "Pantalla completa", "Ecrã inteiro", "Layar penuh", "फ़ुल स्क्रीन", "شاشة كاملة"],
  ["player.subSettings", "Subtitle settings", "Untertitel-Einstellungen", "Ajustes de subtítulos", "Definições de legendas", "Pengaturan subtitle", "सबटाइटल सेटिंग्स", "إعدادات الترجمة"],
  ["settings.sources", "Sources", "Quellen", "Fuentes", "Fontes", "Sumber", "स्रोत", "المصادر"],
  ["settings.country", "Region", "Region", "Región", "Região", "Wilayah", "क्षेत्र", "المنطقة"],
  ["settings.connection", "Connection", "Verbindung", "Conexión", "Ligação", "Koneksi", "कनेक्शन", "الاتصال"],
  ["settings.player", "Player", "Player", "Reproductor", "Reprodutor", "Pemutar", "प्लेयर", "المشغل"],
  ["settings.iptv", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV", "IPTV"],
  ["settings.tracking", "Tracking", "Tracking", "Seguimiento", "Registo", "Pelacakan", "ट्रैकिंग", "التتبع"],
  ["settings.downloads", "Downloads", "Downloads", "Descargas", "Transferências", "Unduhan", "डाउनलोड", "التنزيلات"],
  ["settings.data", "Your data", "Deine Daten", "Tus datos", "Os teus dados", "Data Anda", "आपका डेटा", "بياناتك"],
  ["settings.updates", "Updates", "Updates", "Actualizaciones", "Atualizações", "Pembaruan", "अपडेट", "التحديثات"],
  ["settings.about", "About", "Über", "Acerca de", "Sobre", "Tentang", "परिचय", "حول"],
  ["settings.language", "Language", "Sprache", "Idioma", "Idioma", "Bahasa", "भाषा", "اللغة"],
  ["update.available", "easyPLAY v{v} is available", "easyPLAY v{v} ist verfuegbar", "easyPLAY v{v} esta disponible", "easyPLAY v{v} esta disponivel", "easyPLAY v{v} tersedia", "easyPLAY v{v} उपलब्ध है", "يتوفر إصدار easyPLAY v{v}"],
  ["update.ready", "easyPLAY v{v} is ready to install", "easyPLAY v{v} ist bereit zur Installation", "easyPLAY v{v} esta listo para instalar", "easyPLAY v{v} esta pronto a instalar", "easyPLAY v{v} siap dipasang", "easyPLAY v{v} इंस्टॉल के लिए तैयार है", "easyPLAY v{v} جاهز للتثبيت"],
  ["update.downloading", "Downloading easyPLAY v{v}…", "Lade easyPLAY v{v} herunter…", "Descargando easyPLAY v{v}…", "A transferir easyPLAY v{v}…", "Mengunduh easyPLAY v{v}…", "easyPLAY v{v} डाउनलोड हो रहा है…", "جارٍ تنزيل easyPLAY v{v}…"],
  ["update.current", "You have v{v}", "Installiert: v{v}", "Tienes v{v}", "Tens v{v}", "Anda memakai v{v}", "आपका संस्करण v{v} है", "لديك v{v}"],
  ["update.now", "Update now", "Jetzt aktualisieren", "Actualizar ahora", "Atualizar agora", "Perbarui sekarang", "अभी अपडेट करें", "حدّث الآن"],
  ["update.install", "Install update", "Update installieren", "Instalar actualizacion", "Instalar atualizacao", "Pasang pembaruan", "अपडेट इंस्टॉल करें", "تثبيت التحديث"],
  ["update.restart", "Restart & update", "Neu starten & aktualisieren", "Reiniciar y actualizar", "Reiniciar e atualizar", "Mulai ulang & perbarui", "रीस्टार्ट व अपडेट करें", "أعد التشغيل وحدّث"],
  ["update.get", "Get update", "Update holen", "Obtener actualizacion", "Obter atualizacao", "Dapatkan pembaruan", "अपडेट पाएँ", "احصل على التحديث"],
  ["update.dismiss", "Dismiss", "Schliessen", "Descartar", "Dispensar", "Tutup", "बंद करें", "تجاهل"]
];

const BYO_KEY_ROWS: Array<[string, string, string, string, string, string, string, string]> = IS_BYO_SOURCES
  ? [
  ["about.body", "easyPLAY - a Bring-Your-Own-Sources media player for Smart TVs. Free, no ads, no account. It ships with no content and no built-in sources: add your own IPTV playlists, direct streams, or Stremio addons, or connect to your local easyPLAY server.", "easyPLAY - ein Media-Player fuer eigene Quellen auf Smart TVs. Kostenlos, keine Werbung, kein Konto. Ohne Inhalte und ohne vorgefertigte Quellen: fuege eigene IPTV-Listen, Streams oder Stremio-Addons hinzu oder verbinde deinen lokalen easyPLAY Server.", "easyPLAY: un reproductor multimedia para tus propias fuentes en Smart TV. Gratis, sin anuncios, sin cuenta. No incluye contenido ni fuentes preinstaladas: anade tus listas IPTV, streams o addons de Stremio, o conecta tu servidor local easyPLAY.", "easyPLAY: um leitor multimedia para as tuas proprias fontes na Smart TV. Gratis, sem anuncios, sem conta. Nao inclui conteudo nem fontes predefinidas: adiciona as tuas listas IPTV, streams ou addons Stremio, ou liga ao teu servidor local easyPLAY.", "easyPLAY - pemutar media sumber mandiri untuk Smart TV. Gratis, tanpa iklan, tanpa akun. Tanpa konten dan tanpa sumber bawaan: tambahkan daftar IPTV, stream, atau addon Stremio Anda sendiri, atau sambungkan ke server easyPLAY lokal.", "easyPLAY - Smart TV के लिए आपका अपना मीडिया प्लेयर। मुफ़्त, विज्ञापन नहीं, खाता नहीं। कोई सामग्री या पहले से जुड़े स्रोत शामिल नहीं: अपनी IPTV प्लेलिस्ट, स्ट्रीम या Stremio ऐडऑन जोड़ें, या अपने स्थानीय easyPLAY सर्वर से कनेक्ट करें।", "easyPLAY: مشغل وسائط بمصادرك الخاصة لأجهزة التلفاز الذكية. مجاني بلا إعلانات ولا حساب. لا يحتوي على محتوى ولا مصادر مدمجة: أضف قوائم IPTV أو البث المباشر أو إضافات Stremio الخاصة بك، أو اتصل بخادم easyPLAY المحلي."],
  ["sites.hint", "No sources added yet. Open Settings → Sources or connect your easyPLAY server.", "Noch keine Quellen hinzugefuegt. Oeffne Einstellungen, Quellen oder verbinde deinen easyPLAY Server.", "Aun no hay fuentes. Abre Ajustes, Fuentes o conecta tu servidor easyPLAY.", "Ainda nao ha fontes. Abre Definicoes, Fontes ou liga ao teu servidor easyPLAY.", "Belum ada sumber. Buka Pengaturan, Sumber atau sambungkan ke server easyPLAY Anda.", "अभी कोई स्रोत नहीं जुड़ा। सेटिंग्स → स्रोत खोलें या अपने easyPLAY सर्वर से कनेक्ट करें।", "لا توجد مصادر بعد. افتح الإعدادات ثم المصادر أو اتصل بخادم easyPLAY الخاص بك."],
  ["first.addIndex", "Add a source index", "Quellen-Index hinzufuegen", "Anadir un indice de fuentes", "Adicionar um indice de fontes", "Tambahkan indeks sumber", "स्रोत इंडेक्स जोड़ें", "إضافة فهرس مصادر"]
    ]
  : [
  ["about.body", "easyPLAY - any streaming site, a real player. Free, no ads, no account. MIT licensed. It ships with no content and no sources: you bring both. The server is local: nothing is sent anywhere except to the sites you open.", "easyPLAY - jede Streaming-Seite, ein echter Player. Kostenlos, keine Werbung, kein Konto. MIT-Lizenz. Ohne Inhalte und ohne Quellen: die bringst du mit. Der Server laeuft lokal.", "easyPLAY: cualquier sitio de streaming, un reproductor de verdad. Gratis, sin anuncios, sin cuenta. Licencia MIT. No incluye contenido ni fuentes: los pones tu. El servidor es local.", "easyPLAY: qualquer site de streaming, um leitor a sério. Gratis, sem anuncios, sem conta. Licenca MIT. Nao inclui conteudo nem fontes: trazes tu. O servidor é local.", "easyPLAY - situs streaming apa pun, pemutar sungguhan. Gratis, tanpa iklan, tanpa akun. Lisensi MIT. Tanpa konten dan tanpa sumber: Anda yang menambahkan. Servernya lokal.", "easyPLAY - कोई भी स्ट्रीमिंग साइट, असली प्लेयर। मुफ़्त, विज्ञापन नहीं, खाता नहीं। MIT लाइसेंस। कोई सामग्री या स्रोत शामिल नहीं: वे आप जोड़ते हैं। सर्वर स्थानीय है।", "easyPLAY: أي موقع بث، ومشغل حقيقي. مجاني بلا إعلانات ولا حساب. رخصة MIT. لا يحتوي على محتوى ولا مصادر: أنت تضيفها. الخادم محلي."],
  ["sites.hint", "No site list imported yet. Settings, Sources adds the easyPLAY source index.", "Noch keine Seitenliste. Einstellungen, Quellen fuegt den easyPLAY Quellen-Index hinzu.", "Aun no hay lista de sitios. Ajustes, Fuentes anade el indice de easyPLAY.", "Ainda nao ha lista de sites. Definicoes, Fontes adiciona o indice easyPLAY.", "Belum ada daftar situs. Pengaturan, Sumber menambahkan indeks easyPLAY.", "अभी कोई साइट सूची नहीं। सेटिंग्स, स्रोत से easyPLAY इंडेक्स जोड़ें।", "لا توجد قائمة مواقع بعد. الإعدادات ثم المصادر تضيف فهرس easyPLAY."],
  ["first.addIndex", "Add the easyPLAY index", "easyPLAY-Index hinzufuegen", "Anadir el indice de easyPLAY", "Adicionar o indice easyPLAY", "Tambahkan indeks easyPLAY", "easyPLAY इंडेक्स जोड़ें", "إضافة فهرس easyPLAY"]
    ];

// [en, de, es, pt, in, hi, ar]
const TXT_ROWS: Array<[string, string, string, string, string, string, string]> = [
  ["Saved", "Gespeichert", "Guardado", "Guardado", "Tersimpan", "सहेजा गया", "تم الحفظ"],
  ["Name and URL are required", "Name und URL sind erforderlich", "Se necesitan nombre y URL", "Nome e URL sao necessarios", "Nama dan URL wajib diisi", "नाम और URL ज़रूरी हैं", "الاسم والرابط مطلوبان"],
  ["Source added", "Quelle hinzugefuegt", "Fuente anadida", "Fonte adicionada", "Sumber ditambahkan", "स्रोत जोड़ा गया", "تمت إضافة المصدر"],
  ["Added to favorites", "Zu Favoriten hinzugefuegt", "Anadido a favoritos", "Adicionado aos favoritos", "Ditambahkan ke favorit", "पसंदीदा में जोड़ा", "أُضيف إلى المفضلة"],
  ["Search history cleared", "Suchverlauf geloescht", "Historial de busqueda borrado", "Historico de pesquisa limpo", "Riwayat pencarian dihapus", "खोज इतिहास हटाया", "تم مسح سجل البحث"],
  ["Channel is back in the lists", "Sender ist wieder in den Listen", "El canal vuelve a las listas", "O canal voltou as listas", "Saluran kembali ke daftar", "चैनल सूची में वापस है", "عادت القناة إلى القوائم"],
  ["Channels are back in the lists", "Sender sind wieder in den Listen", "Los canales vuelven a las listas", "Os canais voltaram as listas", "Saluran kembali ke daftar", "चैनल सूची में वापस हैं", "عادت القنوات إلى القوائم"],
  ["Made a seekable MP4", "Abspielbares MP4 erstellt", "MP4 reproducible creado", "MP4 reproduzivel criado", "MP4 siap diputar dibuat", "चलाने योग्य MP4 बनाया", "أُنشئ MP4 قابل للتقديم"],
  ["Simkl disconnected", "Simkl getrennt", "Simkl desconectado", "Simkl desligado", "Simkl diputus", "Simkl डिस्कनेक्ट", "تم فصل Simkl"],
  ["AniList saved", "AniList gespeichert", "AniList guardado", "AniList guardado", "AniList disimpan", "AniList सहेजा", "تم حفظ AniList"],
  ["MAL saved", "MAL gespeichert", "MAL guardado", "MAL guardado", "MAL disimpan", "MAL सहेजा", "تم حفظ MAL"],
  ["No voice input on this device", "Keine Spracheingabe auf diesem Geraet", "Sin entrada de voz en este dispositivo", "Sem entrada de voz neste dispositivo", "Tidak ada input suara di perangkat ini", "इस डिवाइस पर वॉइस इनपुट नहीं", "لا إدخال صوتي على هذا الجهاز"],
  ["Voice input failed, try again", "Spracheingabe fehlgeschlagen, nochmal versuchen", "Fallo la voz, intentalo otra vez", "A voz falhou, tenta outra vez", "Input suara gagal, coba lagi", "वॉइस विफल, फिर कोशिश करें", "فشل الإدخال الصوتي، حاول مرة أخرى"],
  ["Listening…", "Hoert zu…", "Escuchando…", "A ouvir…", "Mendengarkan…", "सुन रहे हैं…", "يستمع…"],
  ["No stream found by fetch — the server needs Chrome for the site browser", "Kein Stream gefunden - der Server braucht Chrome fuer den Seitenbrowser", "Sin stream por fetch: el servidor necesita Chrome para el navegador del sitio", "Sem stream por fetch: o servidor precisa do Chrome para o navegador do site", "Tidak ada stream lewat fetch - server perlu Chrome untuk peramban situs", "fetch से स्ट्रीम नहीं मिली - साइट ब्राउज़र के लिए सर्वर को Chrome चाहिए", "لا بث عبر fetch - الخادم يحتاج Chrome لمتصفح الموقع"],
  ["No supported sites in your catalog for this title — add sources", "Keine passende Seite im Katalog fuer diesen Titel - Quellen hinzufuegen", "Sin sitios compatibles en el catalogo: anade fuentes", "Sem sites compativeis no catalogo: adiciona fontes", "Tidak ada situs cocok di katalog untuk judul ini - tambahkan sumber", "इस शीर्षक के लिए कैटलॉग में कोई साइट नहीं - स्रोत जोड़ें", "لا مواقع مطابقة في الفهرس لهذا العنوان - أضف مصادر"],
  ["Download started — see Downloads", "Download gestartet - siehe Downloads", "Descarga iniciada: mira Descargas", "Transferencia iniciada - ve Transferencias", "Unduhan dimulai - lihat Unduhan", "डाउनलोड शुरू - Downloads देखें", "بدأ التنزيل - انظر التنزيلات"],
  ["Downloading the update — easyPLAY restarts when it is ready", "Update wird geladen - easyPLAY startet danach neu", "Descargando la actualizacion: easyPLAY se reinicia al terminar", "A transferir a atualizacao - o easyPLAY reinicia no fim", "Mengunduh pembaruan - easyPLAY mulai ulang setelah siap", "अपडेट डाउनलोड हो रहा है - तैयार होने पर easyPLAY फिर शुरू होगा", "جارٍ تنزيل التحديث - سيُعاد تشغيل easyPLAY عند الجهوزية"],
  ["Site browsing runs in the desktop app — this client plays via the PC server", "Seitenbrowser gibt es in der Desktop-App - dieser Client spielt ueber den PC-Server", "La navegacion de sitios esta en la app de escritorio: este cliente reproduce via el servidor del PC", "A navegacao de sites esta na app de desktop: este cliente reproduz pelo servidor do PC", "Penjelajahan situs ada di aplikasi desktop - klien ini memutar lewat server PC", "साइट ब्राउज़िंग डेस्कटॉप ऐप में है - यह क्लाइंट PC सर्वर से चलाता है", "تصفح المواقع في تطبيق الحاسوب - هذا العميل يشغّل عبر خادم الحاسوب"],
  ["Proxy change takes effect after restarting the app", "Proxy-Aenderung wirkt nach einem Neustart", "El cambio de proxy se aplica al reiniciar la app", "A mudanca de proxy aplica-se ao reiniciar a app", "Perubahan proxy berlaku setelah aplikasi dimulai ulang", "प्रॉक्सी बदलाव ऐप फिर शुरू करने पर लागू होगा", "تغيير الوكيل يسري بعد إعادة تشغيل التطبيق"],
  ["Paste your Simkl client id first (simkl.com/settings/developer)", "Erst die Simkl-Client-ID einfuegen (simkl.com/settings/developer)", "Pega primero el client id de Simkl (simkl.com/settings/developer)", "Cola primeiro o client id do Simkl (simkl.com/settings/developer)", "Tempel client id Simkl dulu (simkl.com/settings/developer)", "पहले Simkl client id चिपकाएँ (simkl.com/settings/developer)", "ألصق معرّف Simkl أولًا (simkl.com/settings/developer)"],
  ["Authorise it, then close that tab — the token comes back by itself", "Bestaetigen, dann den Tab schliessen - das Token kommt von selbst zurueck", "Autorizalo y cierra esa pestana: el token vuelve solo", "Autoriza e fecha esse separador: o token volta sozinho", "Setujui lalu tutup tab itu - token kembali sendiri", "अनुमति दें, फिर वह टैब बंद करें - टोकन अपने आप आ जाएगा", "اسمح ثم أغلق التبويب - يعود الرمز تلقائيًا"],
  ["Use punchplay.tv/settings/connected-apps to disconnect", "Zum Trennen punchplay.tv/settings/connected-apps nutzen", "Para desconectar usa punchplay.tv/settings/connected-apps", "Para desligar usa punchplay.tv/settings/connected-apps", "Untuk memutus, buka punchplay.tv/settings/connected-apps", "डिस्कनेक्ट के लिए punchplay.tv/settings/connected-apps खोलें", "للفصل استخدم punchplay.tv/settings/connected-apps"],
  ["No stream found by fetch — use \"Site browser\"", "Kein Stream per fetch gefunden - nutze \"Seitenbrowser\"", "Sin stream por fetch: usa \"Navegador de sitios\"", "Sem stream por fetch: usa o \"Navegador de sites\"", "Tidak ada stream lewat fetch - pakai \"Peramban situs\"", "fetch से स्ट्रीम नहीं - \"साइट ब्राउज़र\" इस्तेमाल करें", "لا بث عبر fetch - استخدم \"متصفح الموقع\""],
  ["Site needs a real browser — use the desktop app for this one", "Diese Seite braucht einen echten Browser - nutze die Desktop-App", "Este sitio necesita un navegador real: usa la app de escritorio", "Este site precisa de um navegador real: usa a app de desktop", "Situs ini butuh peramban sungguhan - pakai aplikasi desktop", "इस साइट को असली ब्राउज़र चाहिए - डेस्कटॉप ऐप इस्तेमाल करें", "هذا الموقع يحتاج متصفحًا حقيقيًا - استخدم تطبيق الحاسوب"],
  ["Search channels…", "Sender suchen…", "Buscar canales…", "Procurar canais…", "Cari saluran…", "चैनल खोजें…", "ابحث عن القنوات…"],
  ["Name", "Name", "Nombre", "Nome", "Nama", "नाम", "الاسم"],
  ["Username", "Benutzername", "Usuario", "Utilizador", "Nama pengguna", "उपयोगकर्ता नाम", "اسم المستخدم"],
  ["Password", "Passwort", "Contrasena", "Palavra-passe", "Kata sandi", "पासवर्ड", "كلمة المرور"],
  ["EPG XMLTV URL (optional)", "EPG-XMLTV-URL (optional)", "URL de XMLTV para EPG (opcional)", "URL de XMLTV para EPG (opcional)", "URL XMLTV untuk EPG (opsional)", "EPG के लिए XMLTV URL (वैकल्पिक)", "رابط XMLTV لدليل البرامج (اختياري)"],
  ["Add an index by link (index.json)", "Index per Link hinzufuegen (index.json)", "Anadir un indice por enlace (index.json)", "Adicionar um indice por link (index.json)", "Tambah indeks lewat tautan (index.json)", "लिंक से इंडेक्स जोड़ें (index.json)", "أضف فهرسًا برابط (index.json)"],
  ["WARP DNS, e.g. 87.101.204.72 (empty = automatic)", "WARP-DNS, z.B. 87.101.204.72 (leer = automatisch)", "DNS de WARP, ej. 87.101.204.72 (vacio = automatico)", "DNS do WARP, ex. 87.101.204.72 (vazio = automatico)", "DNS WARP, mis. 87.101.204.72 (kosong = otomatis)", "WARP DNS, जैसे 87.101.204.72 (खाली = स्वचालित)", "DNS لـ WARP، مثال 87.101.204.72 (فارغ = تلقائي)"],
  ["OpenSubtitles API key (free at opensubtitles.com)", "OpenSubtitles-API-Schluessel (kostenlos auf opensubtitles.com)", "Clave API de OpenSubtitles (gratis en opensubtitles.com)", "Chave API do OpenSubtitles (gratis em opensubtitles.com)", "Kunci API OpenSubtitles (gratis di opensubtitles.com)", "OpenSubtitles API कुंजी (opensubtitles.com पर मुफ़्त)", "مفتاح OpenSubtitles (مجاني على opensubtitles.com)"],
  ["SubDL API key (free at subdl.com → Account → API)", "SubDL-API-Schluessel (kostenlos auf subdl.com → Account → API)", "Clave API de SubDL (gratis en subdl.com → Account → API)", "Chave API do SubDL (gratis em subdl.com → Account → API)", "Kunci API SubDL (gratis di subdl.com → Account → API)", "SubDL API कुंजी (subdl.com → Account → API पर मुफ़्त)", "مفتاح SubDL (مجاني على subdl.com → Account → API)"],
  ["Subsource API key (free at subsource.net → Account → API)", "Subsource-API-Schluessel (kostenlos auf subsource.net → Account → API)", "Clave API de Subsource (gratis en subsource.net → Account → API)", "Chave API do Subsource (gratis em subsource.net → Account → API)", "Kunci API Subsource (gratis di subsource.net → Account → API)", "Subsource API कुंजी (subsource.net → Account → API पर मुफ़्त)", "مفتاح Subsource (مجاني على subsource.net → Account → API)"],
  ["Subtitle addon (Stremio addon manifest.json address)", "Untertitel-Addon (Stremio-Addon manifest.json-Adresse)", "Addon de subtitulos (direccion manifest.json de Stremio)", "Addon de legendas (endereco manifest.json do Stremio)", "Addon subtitle (alamat manifest.json Stremio)", "सबटाइटल ऐडऑन (Stremio manifest.json पता)", "إضافة ترجمة (عنوان manifest.json لـ Stremio)"],
  ["OMDb API key (free at omdbapi.com) — Rotten Tomatoes and Metascore", "OMDb-API-Schluessel (kostenlos auf omdbapi.com) - Rotten Tomatoes und Metascore", "Clave API de OMDb (gratis en omdbapi.com) - Rotten Tomatoes y Metascore", "Chave API do OMDb (gratis em omdbapi.com) - Rotten Tomatoes e Metascore", "Kunci API OMDb (gratis di omdbapi.com) - Rotten Tomatoes dan Metascore", "OMDb API कुंजी (omdbapi.com पर मुफ़्त) - Rotten Tomatoes और Metascore", "مفتاح OMDb (مجاني على omdbapi.com) - Rotten Tomatoes و Metascore"],
  ["Preferred subtitle language(s), e.g. en,es", "Bevorzugte Untertitelsprache(n), z.B. en,de", "Idioma(s) de subtitulos preferidos, ej. en,es", "Idioma(s) de legendas preferidos, ex. en,pt", "Bahasa subtitle pilihan, mis. en,id", "पसंदीदा सबटाइटल भाषा, जैसे en,hi", "لغة الترجمة المفضلة، مثال en,ar"],
  ["Trakt client id", "Trakt-Client-ID", "Client id de Trakt", "Client id do Trakt", "Client id Trakt", "Trakt client id", "معرّف عميل Trakt"],
  ["Trakt client secret", "Trakt-Client-Secret", "Client secret de Trakt", "Client secret do Trakt", "Client secret Trakt", "Trakt client secret", "سر عميل Trakt"],
  ["AniList client id (anilist.co → Settings → Developer)", "AniList-Client-ID (anilist.co → Settings → Developer)", "Client id de AniList (anilist.co → Settings → Developer)", "Client id do AniList (anilist.co → Settings → Developer)", "Client id AniList (anilist.co → Settings → Developer)", "AniList client id (anilist.co → Settings → Developer)", "معرّف عميل AniList (anilist.co → Settings → Developer)"],
  ["MyAnimeList client id (myanimelist.net/apiconfig)", "MyAnimeList-Client-ID (myanimelist.net/apiconfig)", "Client id de MyAnimeList (myanimelist.net/apiconfig)", "Client id do MyAnimeList (myanimelist.net/apiconfig)", "Client id MyAnimeList (myanimelist.net/apiconfig)", "MyAnimeList client id (myanimelist.net/apiconfig)", "معرّف عميل MyAnimeList (myanimelist.net/apiconfig)"],
  ["AniList access token (or use Connect above)", "AniList-Zugangstoken (oder oben Verbinden nutzen)", "Token de AniList (o usa Conectar arriba)", "Token do AniList (ou usa Ligar acima)", "Token AniList (atau pakai Sambungkan di atas)", "AniList टोकन (या ऊपर कनेक्ट करें)", "رمز AniList (أو استخدم الاتصال أعلاه)"],
  ["MyAnimeList access token (or use Connect above)", "MyAnimeList-Zugangstoken (oder oben Verbinden nutzen)", "Token de MyAnimeList (o usa Conectar arriba)", "Token do MyAnimeList (ou usa Ligar acima)", "Token MyAnimeList (atau pakai Sambungkan di atas)", "MyAnimeList टोकन (या ऊपर कनेक्ट करें)", "رمز MyAnimeList (أو استخدم الاتصال أعلاه)"],
  ["Simkl client id", "Simkl-Client-ID", "Client id de Simkl", "Client id do Simkl", "Client id Simkl", "Simkl client id", "معرّف عميل Simkl"],
  ["Subfolder inside downloads/, e.g. Movies (empty = the root)", "Unterordner in downloads/, z.B. Filme (leer = Wurzel)", "Subcarpeta en downloads/, ej. Peliculas (vacio = raiz)", "Subpasta em downloads/, ex. Filmes (vazio = raiz)", "Subfolder di downloads/, mis. Film (kosong = akar)", "downloads/ में सबफ़ोल्डर, जैसे Movies (खाली = मूल)", "مجلد فرعي داخل downloads/، مثال Movies (فارغ = الجذر)"],
  ["Filter sources…", "Quellen filtern…", "Filtrar fuentes…", "Filtrar fontes…", "Saring sumber…", "स्रोत छाँटें…", "تصفية المصادر…"],
  ["Search on", "Suchen auf", "Buscar en", "Procurar em", "Cari di", "यहाँ खोजें", "ابحث في"],
  ["Trakt connected — what you watch is scrobbled (80 % = watched)", "Trakt verbunden - Gesehenes wird uebertragen (80 % = gesehen)", "Trakt conectado: lo que ves se registra (80 % = visto)", "Trakt ligado - o que vês e registado (80 % = visto)", "Trakt tersambung - tontonan tercatat (80 % = sudah)", "Trakt जुड़ा - देखा हुआ दर्ज होता है (80 % = देखा)", "تم ربط Trakt - ما تشاهده يُسجّل (80 % = مشاهدة)"],
  ["Simkl connected — a watch past 80 % is marked there", "Simkl verbunden - ab 80 % wird dort markiert", "Simkl conectado: lo pasado de 80 % se marca alli", "Simkl ligado - acima de 80 % fica marcado", "Simkl tersambung - lewat 80 % ditandai di sana", "Simkl जुड़ा - 80 % से आगे वहाँ चिह्नित", "تم ربط Simkl - ما يتجاوز 80 % يُعلَّم هناك"],
  ["PunchPlay connected — playback events sync automatically", "PunchPlay verbunden - Wiedergabe wird automatisch abgeglichen", "PunchPlay conectado: la reproduccion se sincroniza sola", "PunchPlay ligado - a reproducao sincroniza sozinha", "PunchPlay tersambung - pemutaran tersinkron otomatis", "PunchPlay जुड़ा - प्लेबैक अपने आप सिंक", "تم ربط PunchPlay - التشغيل يُزامَن تلقائيًا"],
  ["Paste your AniList app client id first", "Erst die AniList-App-Client-ID einfuegen", "Pega primero el client id de tu app AniList", "Cola primeiro o client id da tua app AniList", "Tempel client id aplikasi AniList dulu", "पहले अपनी AniList ऐप की client id चिपकाएँ", "ألصق معرّف تطبيق AniList أولًا"],
  ["Paste your MAL app client id first", "Erst die MAL-App-Client-ID einfuegen", "Pega primero el client id de tu app MAL", "Cola primeiro o client id da tua app MAL", "Tempel client id aplikasi MAL dulu", "पहले अपनी MAL ऐप की client id चिपकाएँ", "ألصق معرّف تطبيق MAL أولًا"],
  ["Saved — restart easyPLAY to apply it", "Gespeichert - easyPLAY neu starten, um es anzuwenden", "Guardado: reinicia easyPLAY para aplicarlo", "Guardado - reinicia o easyPLAY para aplicar", "Tersimpan - mulai ulang easyPLAY untuk menerapkan", "सहेजा - लागू करने के लिए easyPLAY फिर शुरू करें", "تم الحفظ - أعد تشغيل easyPLAY للتطبيق"],
  ["Server saved - reloading…", "Server gespeichert - neu laden…", "Servidor guardado: recargando…", "Servidor guardado - a recarregar…", "Server disimpan - memuat ulang…", "सर्वर सहेजा - फिर लोड हो रहा है…", "تم حفظ الخادم - جارٍ إعادة التحميل…"]
];

const DICTS: Record<Lang, Dict> = { en: {}, ar: {}, de: {}, es: {}, hi: {}, in: {}, pt: {} };
for (const row of [...KEY_ROWS, ...BYO_KEY_ROWS]) {
  for (let i = 0; i < DICT_LANGS.length; i++) {
    const v = row[i + 1];
    if (v) DICTS[DICT_LANGS[i]][row[0]] = v;
  }
}

const TEXT: Partial<Record<Lang, Dict>> = { de: {}, es: {}, pt: {}, in: {}, hi: {}, ar: {} };
for (const row of TXT_ROWS) {
  for (let i = 0; i < TXT_LANGS.length; i++) {
    const v = row[i + 1];
    if (v) TEXT[TXT_LANGS[i]]![row[0]] = v;
  }
}

const STORAGE = 'easyplay.lang';
const listeners = new Set<() => void>();

function initialLang(): Lang {
  const saved = lsGet(STORAGE) as Lang | null;
  if (saved && DICTS[saved]) return saved;
  try {
    const nav = (navigator.language || 'en').slice(0, 2).toLowerCase();
    if (nav === 'id') return 'in';
    if (DICTS[nav as Lang]) return nav as Lang;
  } catch { /* navigator unavailable */ }
  return 'en';
}

let current: Lang = initialLang();

function apply(): void {
  try {
    document.documentElement.lang = current;
    document.documentElement.dir = current === 'ar' ? 'rtl' : 'ltr';
  } catch { /* no document */ }
}
apply();

export function setLang(lang: Lang): void {
  if (!DICTS[lang]) return;
  current = lang;
  lsSet(STORAGE, lang);
  apply();
  for (const fn of listeners) fn();
}

export function t(key: string): string {
  return DICTS[current][key] ?? DICTS.en[key] ?? key;
}

export function tt(english: string): string {
  return TEXT[current]?.[english] ?? english;
}

export const I18N_KEYS: readonly string[] = [...KEY_ROWS, ...BYO_KEY_ROWS].map((row) => row[0]);
export const I18N_TEXT_KEYS: readonly string[] = TXT_ROWS.map((row) => row[0]);

export function getDictForLang(lang: Lang): Readonly<Dict> {
  return DICTS[lang];
}

export function getTextDictForLang(lang: Lang): Readonly<Dict> {
  if (lang === 'en') {
    const out: Dict = {};
    for (let i = 0; i < TXT_ROWS.length; i++) out[TXT_ROWS[i][0]] = TXT_ROWS[i][0];
    return out;
  }
  return TEXT[lang] ?? {};
}

export function useLang(): Lang {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => current
  );
}
