const express = require('express');
const cors = require('cors');
const youtubedl = require('youtube-dl-exec');
const ffmpeg = require('ffmpeg-static'); 
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { exec } = require('child_process');
const https = require('https');
const http = require('http');
const cron = require('node-cron');
const rateLimit = require('express-rate-limit'); 

const app = express();
app.use(cors()); 
app.use(express.json());

// =================================================================
// 🛡️ منطقة الحماية والأمان (SECURITY ZONE) 🛡️
// =================================================================

const downloadLimiter = rateLimit({
    windowMs: 10 * 60 * 1000, 
    max: 15, 
    message: { error: 'إنت بتطلب عمليات كتير أوي في وقت قصير! استهدى بالله واستنى 10 دقايق.' },
    standardHeaders: true,
    legacyHeaders: false,
});

app.use('/api/download', downloadLimiter); 
app.use('/api/info', downloadLimiter); 

function sanitizeMediaUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const isValidDomain = /^(https?:\/\/)?([a-zA-Z0-9-]+\.)?(youtube\.com|youtu\.be|twitter\.com|x\.com|facebook\.com|fb\.watch|instagram\.com|tiktok\.com)\/.+$/.test(url);
    const hasDangerousChars = /[&|;$`'"\\<>\s]/.test(url);
    
    if (isValidDomain && !hasDangerousChars) {
        return true; 
    }
    return false; 
}
// =================================================================

const downloadsDir = path.join(__dirname, 'downloads');
if (!fs.existsSync(downloadsDir)) fs.mkdirSync(downloadsDir);

const upload = multer({ dest: downloadsDir });

const clients = {};

app.get('/api/progress', (req, res) => {
    const id = req.query.id;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    clients[id] = res;
    req.on('close', () => { 
        if(clients[id]) { clients[id].end(); delete clients[id]; }
    });
});

function formatBytes(bytes, lang = 'ar') {
    const unknownTxt = lang === 'en' ? "Unknown" : "غير معروف";
    if (!bytes || bytes === 0) return unknownTxt;
    const k = 1024;
    if (bytes < k * k) return (bytes / k).toFixed(2) + " KB"; 
    return (bytes / (k * k)).toFixed(2) + " MB"; 
}

app.get('/api/proxy', (req, res) => {
    const imageUrl = req.query.url;
    if (!imageUrl) return res.status(400).send('No image URL provided');

    const client = imageUrl.startsWith('https') ? https : http;
    client.get(imageUrl, {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36',
            'Referer': 'https://www.instagram.com/',
            'Accept': 'image/webp,image/apng,image/*,*/*;q=0.8'
        }
    }, (response) => {
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
            return res.redirect(`/api/proxy?url=${encodeURIComponent(response.headers.location)}`);
        }
        res.setHeader('Content-Type', response.headers['content-type'] || 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        response.pipe(res);
    }).on('error', (err) => {
        console.error("Proxy Error:", err.message);
        res.redirect('https://images.unsplash.com/photo-1611162617474-5b21e879e113?q=80&w=500&auto=format&fit=crop');
    });
});

app.post('/api/info', async (req, res) => {
    const { url, lang = 'ar' } = req.body; 

    if (!sanitizeMediaUrl(url)) {
        return res.status(400).json({ success: false, error: lang === 'en' ? 'Invalid or unsupported URL.' : 'الرابط غير صالح أو غير مدعوم.' });
    }

    console.log(`[1] Fetching details for: ${url} | Language: ${lang}`);

    const txtAudio = lang === 'en' ? "Audio" : "صوت";
    const txtVideo = lang === 'en' ? "Video" : "فيديو";
    const txtHQ = lang === 'en' ? "High Quality Audio (MP3)" : "صوت MP3 (جودة عالية)";

    try {
        const ytOptions = {
            dumpSingleJson: true, 
            noCheckCertificates: true, 
            noWarnings: true, 
            preferFreeFormats: true,
            ignoreErrors: true, 
            extractorArgs: 'twitter:api=syndication',
            flatPlaylist: true 
        };

        const output = await youtubedl(url, ytOptions);

        if (!output) throw new Error(lang === 'en' ? 'No data found.' : 'لم يتم العثور على بيانات.');

        if (output._type === 'playlist' || (output.entries && output.entries.length > 0)) {
            const entries = output.entries.map(e => ({
                id: e.id, title: e.title, url: e.url || `https://www.youtube.com/watch?v=${e.id}`, duration: e.duration,
                thumbnail: e.thumbnails ? e.thumbnails[e.thumbnails.length - 1].url : null
            })).filter(e => e.title && e.url);
            return res.json({ success: true, isPlaylist: true, title: output.title, entries });
        }

        let finalThumbnail = output.thumbnail;
        if (!finalThumbnail && output.thumbnails && output.thumbnails.length > 0) {
            finalThumbnail = output.thumbnails[output.thumbnails.length - 1].url;
        }

        let formats = [];
        let addedQualities = new Set(); 
        let hasAudioOption = false; 

        if (output.formats) {
            output.formats.forEach(f => {
                if ((url.includes('twitter') || url.includes('x.com')) && f.protocol && (f.protocol.includes('m3u8') || f.protocol.includes('hls'))) return; 
                let fileSizeRaw = f.filesize || f.filesize_approx;
                if (!fileSizeRaw && output.duration && f.tbr) fileSizeRaw = output.duration * f.tbr * 125; 
                let displaySize = formatBytes(fileSizeRaw, lang);

                if (f.acodec !== 'none' && f.vcodec === 'none') {
                    hasAudioOption = true;
                    const qLabel = `${txtAudio} ${f.ext.toUpperCase()} (${Math.round(f.abr || 0)}kbps) 🎵`;
                    if (!addedQualities.has(qLabel)) {
                        addedQualities.add(qLabel);
                        formats.push({ type: 'audio', quality: qLabel, size: displaySize, url: f.url, format_id: f.format_id, sortWeight: f.abr || 0, needsMerge: 'false' });
                    }
                }
                else if (f.vcodec !== 'none' && f.height) {
                    const resLabel = `${f.height}p`;
                    if (!addedQualities.has(resLabel)) {
                        addedQualities.add(resLabel);
                        const hasAudio = f.acodec !== 'none';
                        const qLabel = `${txtVideo} ${resLabel} ${f.ext.toUpperCase()} 🎬`;
                        formats.push({ type: 'video', quality: qLabel, size: displaySize, url: f.url, format_id: f.format_id, sortWeight: f.height * 1000 + (hasAudio ? 100 : 0), needsMerge: !hasAudio ? 'true' : 'false' });
                    }
                }
            });
        }

        if (!hasAudioOption && output.formats && output.formats.length > 0) {
            let estimatedAudioSize = formatBytes(output.duration ? output.duration * 16000 : 0, lang);
            formats.push({ type: 'audio', quality: `${txtHQ}`, size: estimatedAudioSize, url: output.original_url || url, format_id: 'best', sortWeight: 9999, needsMerge: 'false' });
        }

        formats.sort((a, b) => b.sortWeight - a.sortWeight);
        res.json({ success: true, isPlaylist: false, title: output.title, thumbnail: finalThumbnail, formats: formats });

    } catch (error) {
        console.error("🚨 [Server Error]:", error.message);
        res.status(500).json({ success: false, error: 'Could not fetch video details.' });
    }
});

app.get('/api/download', async (req, res) => {
    req.setTimeout(0);
    res.setTimeout(0);

    const { url, format_id, type, needsMerge, customName, clientId, trimStart, trimEnd } = req.query;

    if (!sanitizeMediaUrl(url)) {
        return res.status(400).send('الرابط غير صالح أو غير مدعوم.');
    }

    try {
        let safeName = customName ? customName.replace(/[/\\?%*:|"<>]/g, '-') : 'Nexus_Media';
        const ext = type === 'audio' ? 'mp3' : 'mp4';
        const finalFileName = `${safeName}.${ext}`;
        const ticketId = req.query.ticketId || `Ticket_${Date.now()}`;
        const tempFileName = `${ticketId}_${safeName}.${ext}`;
        const filePath = path.join(downloadsDir, tempFileName);

        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(finalFileName)}`);
        res.setHeader('Content-Type', type === 'audio' ? 'audio/mpeg' : 'video/mp4');

        let ytDlpOptions = {
            output: filePath,
            ffmpegLocation: ffmpeg,
            noCheckCertificates: true,
            ignoreErrors: true, 
            extractorArgs: 'twitter:api=syndication'
        };

        if (trimStart && trimEnd) {
            ytDlpOptions.downloadSections = `*${trimStart}-${trimEnd}`;
            ytDlpOptions.forceKeyframesAtCuts = true;
        }

        if (type === 'audio') {
            ytDlpOptions.format = (format_id !== 'undefined' && format_id !== 'best') ? format_id : 'bestaudio/best';
            ytDlpOptions.extractAudio = true;
            ytDlpOptions.audioFormat = 'mp3';
            ytDlpOptions.embedThumbnail = true;
            ytDlpOptions.addMetadata = true;
            ytDlpOptions.embedSubs = true;
            ytDlpOptions.writeSubs = true;
            ytDlpOptions.writeAutoSubs = true; 
            ytDlpOptions.subLangs = 'all,-live_chat'; 
        } else if (needsMerge === 'true') {
            ytDlpOptions.format = `${format_id}+bestaudio[ext=m4a]/bestaudio/best`;
            ytDlpOptions.mergeOutputFormat = 'mp4';
        } else {
            ytDlpOptions.format = format_id !== 'undefined' ? format_id : 'best';
        }

        const subprocess = youtubedl.exec(url, ytDlpOptions);

        subprocess.stdout.on('data', (data) => {
            const output = data.toString();
            const match = output.match(/\[download\]\s+([\d\.]+)%/);
            if (match && clientId && clients[clientId]) {
                clients[clientId].write(`data: ${match[1]}\n\n`); 
            }
        });

        try {
            await subprocess;
        } catch (err) {
            console.log("⚠️ [Download Warning]:", err.message);
        }

        if (clientId && clients[clientId]) {
            clients[clientId].write(`data: DONE\n\n`);
            clients[clientId].end();
            delete clients[clientId];
        }

        // 🔥 هنا التغيير: السيرفر هيبعتلك الملف، بس مش هيمسحه! هيسيبه في الخزنة
        if (fs.existsSync(filePath)) {
            const fileStream = fs.createReadStream(filePath);
            fileStream.on('error', (err) => console.error(err));
            
            // لو التاب لسه مفتوحة هيبعت الملف، لو التاب اتقفلت مش هيعمل إيرور والملف هيفضل محفوظ
            if (!res.closed) {
                fileStream.pipe(res);
            }
        } else {
            if (!res.headersSent) res.status(500).send('فشل التحميل.');
            else res.end();
        }

    } catch (error) {
        console.error("🚨 [Critical Error]:", error.message);
        if (!res.headersSent) res.status(500).send('حدث خطأ غير متوقع.');
        else res.end();
    }
});

app.post('/api/convert', upload.single('video'), (req, res) => {
    if (!req.file) return res.status(400).send('لم يتم رفع أي ملف.');
    const quality = req.body.quality || '128k'; 
    const validQualities = ['32k', '48k', '64k', '128k', '320k'];
    const safeQuality = validQualities.includes(quality) ? quality : '128k';
    const inputPath = req.file.path;
    const originalName = path.parse(req.file.originalname).name;
    const outputFileName = `Audio_${originalName}.mp3`;
    const outputPath = path.join(downloadsDir, outputFileName);

    const command = `"${ffmpeg}" -i "${inputPath}" -vn -b:a ${safeQuality} "${outputPath}" -y`;
    
    exec(command, { maxBuffer: 1024 * 1024 * 50 }, (error, stdout, stderr) => {
        if (error) {
            console.error('🚨 Conversion error:', error.message);
            if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
            return res.status(500).send('فشل التحويل.');
        }
        res.download(outputPath, outputFileName, (err) => {
            if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
            if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath); // هنا برضه بنسيب التنظيف اليدوي للتحويل فقط
        });
    });
});

// ==================================================
// 🛠️ أنظمة الصيانة التلقائية (الخزنة والتحديث) 🛠️
// ==================================================

// 1. عامل النظافة (الخزنة): كل ساعة ينضف الملفات اللي عدى عليها ساعتين
cron.schedule('0 * * * *', () => {
    console.log('🧹 [عامل النظافة] جاري فحص الخزنة ومسح الملفات القديمة...');
    if (!fs.existsSync(downloadsDir)) return;
    
    const files = fs.readdirSync(downloadsDir);
    const now = Date.now();
    let deletedCount = 0;

    files.forEach(file => {
        const filePath = path.join(downloadsDir, file);
        const stats = fs.statSync(filePath);
        // لو الملف مر عليه أكتر من ساعتين (2 * 60 * 60 * 1000 ملي ثانية) يتمسح
        if (now - stats.mtimeMs > 2 * 60 * 60 * 1000) { 
            fs.unlinkSync(filePath);
            deletedCount++;
        }
    });
    if(deletedCount > 0) console.log(`✅ [نجاح] تم تنظيف ${deletedCount} ملف قديم من الخزنة.`);
});

// 2. التحديث الشامل: يشتغل على اللاب والسيرفر وكل حاجة (NPM Update)
cron.schedule('0 4 * * *', () => {
    console.log('⏰ [تحديث تلقائي] جاري تحديث مكتبة التحميل و yt-dlp...');
    exec('npm install youtube-dl-exec@latest', (error, stdout, stderr) => {
        if (error) {
            console.error('🚨 [فشل التحديث]:', error.message);
            return;
        }
        console.log('✅ [نجاح] تم التحديث الشامل بنجاح:\n', stdout);
    });
});
// ==================================================
// ==================================================
// 🔐 نظام الخزنة واسترجاع الملفات (Vault System) 🔐
// ==================================================
app.get('/api/vault', (req, res) => {
    const { ticketId } = req.query;
    if (!ticketId) return res.status(400).send('لازم تكتب رقم التذكرة.');

    const files = fs.readdirSync(downloadsDir);
    // بندور على أي ملف بيحتوي على رقم التذكرة دي
    const foundFile = files.find(f => f.includes(ticketId));

    if (foundFile) {
        const filePath = path.join(downloadsDir, foundFile);
        res.download(filePath, foundFile, (err) => {
            if (err) console.error("Vault Error:", err);
        });
    } else {
        res.status(404).send('الملف لسه بيجهز، أو رقم التذكرة غلط، أو عدى عليه ساعتين واتمسح.');
    }
});
const PORT = 3000;
app.listen(PORT, () => console.log(`🚀 Ultimate Server running on http://localhost:${PORT}`));