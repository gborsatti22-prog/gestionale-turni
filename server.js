const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const cors = require('cors');
const webpush = require('web-push');
const nodemailer = require('nodemailer');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

// --- CONFIGURAZIONE SEGRETI E CREDENZIALI SUPER ADMIN ---
const SUPERADMIN_EMAIL = (process.env.SUPERADMIN_EMAIL || (IS_PROD ? '' : 'superadmin@localhost')).trim().toLowerCase();
const SUPERADMIN_PASS = process.env.SUPERADMIN_PASSWORD || (IS_PROD ? '' : 'dev-superadmin-pass');
const RAW_AUTH_SECRET = process.env.AUTH_SECRET || (IS_PROD ? '' : 'dev-local-auth-secret-change-in-production-32chars');

if (IS_PROD && (!SUPERADMIN_EMAIL || !SUPERADMIN_PASS || RAW_AUTH_SECRET.length < 32)) {
    console.error("❌ ERRORE CRITICO DI SICUREZZA: in produzione devi impostare SUPERADMIN_EMAIL, SUPERADMIN_PASSWORD e AUTH_SECRET (almeno 32 caratteri).");
    process.exit(1);
}

const AUTH_SECRET = Buffer.from(RAW_AUTH_SECRET, 'utf8');
const SESSION_COOKIE_NAME = 'gt_session';

// --- CONFIGURAZIONE EMAIL TRANSAZIONALI (BREVO HTTPS API 443 + FALLBACK GMAIL SMTP) ---
const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
const SMTP_USER = (process.env.SMTP_USER || '').trim().toLowerCase();
const SMTP_PASS = (process.env.SMTP_PASS || '').replace(/\s+/g, '');
const SENDER_EMAIL = (process.env.SENDER_EMAIL || SMTP_USER).trim().toLowerCase();
const SMTP_FROM_NAME = (process.env.SMTP_FROM_NAME || 'Gestionale Turni').trim();

const BREVO_ENABLED = Boolean(BREVO_API_KEY && SENDER_EMAIL);
const SMTP_ENABLED = Boolean(SMTP_USER && SMTP_PASS);
const EMAIL_ENABLED = BREVO_ENABLED || SMTP_ENABLED;
const CONFIGURED_APP_URL = (process.env.APP_URL || (process.env.ALLOWED_ORIGIN || '').split(',')[0] || '').trim().replace(/\/$/, '');

const mailTransporter = SMTP_ENABLED
    ? nodemailer.createTransport({
          host: 'smtp.gmail.com',
          port: 465,
          secure: true,
          auth: {
              user: SMTP_USER,
              pass: SMTP_PASS
          }
      })
    : null;

if (BREVO_ENABLED) {
    console.log(`📧 Brevo HTTP API (porta 443) configurato con mittente ${SENDER_EMAIL}`);
} else if (SMTP_ENABLED) {
    console.log(`📧 Gmail SMTP configurato per ${SMTP_USER}`);
} else {
    console.warn("⚠️ Nessun provider email configurato: imposta BREVO_API_KEY + SENDER_EMAIL (consigliato su Render) oppure SMTP_USER + SMTP_PASS.");
}

function getBaseAppUrl(req) {
    if (CONFIGURED_APP_URL) return CONFIGURED_APP_URL;
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const host = req.get('host');
    return `${proto}://${host}`;
}

async function inviaEmailTransazionale({ to, subject, html }) {
    if (!EMAIL_ENABLED) {
        console.log(`📧 [SIMULAZIONE EMAIL] A: ${to} | Oggetto: ${subject}\n${html}`);
        return { sent: false, simulated: true, error: "Provider email non configurato sul server (imposta BREVO_API_KEY e SENDER_EMAIL su Render)." };
    }

    // 1. Invio tramite Brevo HTTPS API (porta 443 - funziona su Render Free senza dominio)
    if (BREVO_ENABLED) {
        try {
            const response = await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'accept': 'application/json',
                    'api-key': BREVO_API_KEY,
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    sender: { name: SMTP_FROM_NAME, email: SENDER_EMAIL },
                    to: [{ email: to }],
                    subject,
                    htmlContent: html
                })
            });

            if (!response.ok) {
                const errText = await response.text();
                console.error("❌ Errore Brevo API:", response.status, errText);
                return { sent: false, error: `Errore Brevo (${response.status}): ${errText}` };
            }

            console.log(`✅ Email inviata via Brevo a ${to}`);
            return { sent: true };
        } catch (err) {
            console.error("❌ Errore rete Brevo API:", err.message);
            return { sent: false, error: err.message };
        }
    }

    // 2. Fallback Gmail SMTP
    try {
        await mailTransporter.sendMail({
            from: `"${SMTP_FROM_NAME.replace(/"/g, '')}" <${SMTP_USER}>`,
            to,
            subject,
            html
        });
        console.log(`✅ Email inviata via Gmail SMTP a ${to}`);
        return { sent: true };
    } catch (err) {
        console.error("❌ Errore invio email Gmail SMTP:", err.message);
        return { sent: false, error: err.message };
    }
}

const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@gestionale-turni.it';

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log("🔔 Web Push VAPID configurato correttamente!");
} else {
    console.warn("⚠️ Chiavi VAPID non configurate: imposta VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY.");
}

// --- PRESET CCNL SUPPORTATI ---
const CCNL_PRESETS = {
    fipe: { codice: 'fipe', nome: 'CCNL Pubblici Esercizi / Ristorazione (FIPE)', notturnoStartHour: 0, fasciaNotturna: '24:00 - 06:00', riposoMinimoOre: 11 },
    commercio: { codice: 'commercio', nome: 'CCNL Terziario / Commercio (Confcommercio)', notturnoStartHour: 22, fasciaNotturna: '22:00 - 06:00', riposoMinimoOre: 11 },
    logistica: { codice: 'logistica', nome: 'CCNL Logistica / Trasporti / Rider', notturnoStartHour: 22, fasciaNotturna: '22:00 - 06:00', riposoMinimoOre: 11 },
    custom_24: { codice: 'custom_24', nome: 'Personalizzato (Notturno 24:00 - 06:00)', notturnoStartHour: 0, fasciaNotturna: '24:00 - 06:00', riposoMinimoOre: 11 },
    custom_22: { codice: 'custom_22', nome: 'Personalizzato (Notturno 22:00 - 06:00)', notturnoStartHour: 22, fasciaNotturna: '22:00 - 06:00', riposoMinimoOre: 11 }
};

function getCcnlConfig(codiceCcnl) {
    const key = String(codiceCcnl || 'fipe').trim().toLowerCase();
    return CCNL_PRESETS[key] || CCNL_PRESETS.fipe;
}

function normalizzaSantoPatrono(valore) {
    if (!valore) return '';
    const match = String(valore).trim().match(/^(\d{1,2})[\/\-](\d{1,2})$/);
    if (!match) return '';
    const gg = parseInt(match[1], 10);
    const mm = parseInt(match[2], 10);
    if (gg < 1 || gg > 31 || mm < 1 || mm > 12) return '';
    return `${String(gg).padStart(2, '0')}/${String(mm).padStart(2, '0')}`;
}

function normalizzaEmail(email) {
    return String(email || '').trim().toLowerCase();
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// --- SICUREZZA PASSWORD (SCRYPT + COMPATIBILITÀ ACCOUNT ESISTENTI) ---
function hashPassword(plainPassword) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(plainPassword), salt, 64).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyPassword(plainPassword, storedPassword) {
    if (!storedPassword || plainPassword === undefined || plainPassword === null) {
        return { valid: false, needsUpgrade: false };
    }
    const input = String(plainPassword);
    const stored = String(storedPassword);

    if (stored.startsWith('scrypt$')) {
        const parts = stored.split('$');
        if (parts.length !== 3) return { valid: false, needsUpgrade: false };
        const [, salt, originalHex] = parts;
        const derived = crypto.scryptSync(input, salt, 64);
        const original = Buffer.from(originalHex, 'hex');
        if (derived.length !== original.length) return { valid: false, needsUpgrade: false };
        return { valid: crypto.timingSafeEqual(derived, original), needsUpgrade: false };
    }

    const a = crypto.createHash('sha256').update(input).digest();
    const b = crypto.createHash('sha256').update(stored).digest();
    const valid = crypto.timingSafeEqual(a, b);
    return { valid, needsUpgrade: valid };
}

function safeEqualStrings(a, b) {
    const hashA = crypto.createHash('sha256').update(String(a || '')).digest();
    const hashB = crypto.createHash('sha256').update(String(b || '')).digest();
    return crypto.timingSafeEqual(hashA, hashB);
}

// --- TOKEN DI SESSIONE FIRMATO + COOKIE HTTPONLY ---
function signSessionToken(payloadObj) {
    const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
    const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
    return `${body}.${sig}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
    if (!safeEqualStrings(sig, expectedSig)) return null;

    try {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (payload.exp && Date.now() > payload.exp) return null;
        return payload;
    } catch {
        return null;
    }
}

function parseCookies(req) {
    const header = req.headers.cookie || '';
    const cookies = {};
    header.split(';').forEach(part => {
        const idx = part.indexOf('=');
        if (idx > -1) {
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            cookies[k] = decodeURIComponent(v);
        }
    });
    return cookies;
}

function setSessionCookie(res, payloadObj, maxAgeMs) {
    const token = signSessionToken(payloadObj);
    res.cookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure: IS_PROD,
        sameSite: 'strict',
        maxAge: maxAgeMs,
        path: '/'
    });
}

function clearSessionCookie(res) {
    res.clearCookie(SESSION_COOKIE_NAME, {
        httpOnly: true,
        secure: IS_PROD,
        sameSite: 'strict',
        path: '/'
    });
}

// --- RATE LIMITER PER ENDPOINT PUBBLICI AUTH ---
const authAttempts = new Map();
function checkRateLimit(req, res, next) {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    const windowMs = 5 * 60 * 1000;
    const maxAttempts = 25;

    let entry = authAttempts.get(ip);
    if (!entry || now > entry.resetAt) {
        entry = { count: 0, resetAt: now + windowMs };
    }
    entry.count += 1;
    authAttempts.set(ip, entry);

    if (authAttempts.size > 2000) {
        for (const [k, v] of authAttempts.entries()) {
            if (now > v.resetAt) authAttempts.delete(k);
        }
    }

    if (entry.count > maxAttempts) {
        return res.status(429).json({ success: false, message: "Troppi tentativi ravvicinati. Attendi qualche minuto e riprova." });
    }
    next();
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

// --- HEADER DI SICUREZZA HTTP ---
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    );
    if (IS_PROD) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
});

// --- CORS SICURO ---
app.use(cors((req, callback) => {
    const origin = req.header('Origin');
    if (!origin) return callback(null, { origin: true, credentials: true });

    const allowedEnv = (process.env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);
    if (allowedEnv.length > 0) {
        return callback(null, { origin: allowedEnv.includes(origin), credentials: true });
    }

    if (!IS_PROD) {
        return callback(null, { origin: true, credentials: true });
    }
    callback(null, { origin: false });
}));

app.use(express.static('public'));

// 1. CONNESSIONE AL DATABASE CLOUD (NEON / POSTGRESQL)
const isLocalDb = !process.env.DATABASE_URL || process.env.DATABASE_URL.includes('localhost');
const sslConfig = isLocalDb
    ? false
    : {
        rejectUnauthorized: process.env.DATABASE_SSL_NO_VERIFY === 'true' ? false : true,
        ca: process.env.DATABASE_CA_CERT ? process.env.DATABASE_CA_CERT.replace(/\\n/g, '\n') : undefined
    };

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: sslConfig
});

// 2. CREAZIONE TABELLE, INDICI E MIGRAZIONE NON DISTRUTTIVA
async function creaTabelle() {
    const queries = `
        CREATE TABLE IF NOT EXISTS aziende (id SERIAL PRIMARY KEY, nome_locale TEXT);
        CREATE TABLE IF NOT EXISTS impostazioni (
            id SERIAL PRIMARY KEY,
            nome_business TEXT,
            emoji_business TEXT,
            ccnl TEXT DEFAULT 'fipe',
            santo_patrono TEXT DEFAULT '',
            azienda_id INTEGER
        );
        CREATE TABLE IF NOT EXISTS reparti (id SERIAL PRIMARY KEY, nome TEXT, richiede_veicolo BOOLEAN, azienda_id INTEGER);
        CREATE TABLE IF NOT EXISTS utenti (
            id SERIAL PRIMARY KEY,
            nome TEXT,
            email TEXT UNIQUE,
            ruolo TEXT,
            reparto TEXT,
            password TEXT,
            email_verificata BOOLEAN DEFAULT TRUE,
            token_version INTEGER DEFAULT 1,
            azienda_id INTEGER
        );
        CREATE TABLE IF NOT EXISTS email_tokens (
            id SERIAL PRIMARY KEY,
            utente_id INTEGER NOT NULL,
            token_hash TEXT UNIQUE NOT NULL,
            tipo TEXT NOT NULL,
            scadenza TIMESTAMPTZ NOT NULL,
            creato_il TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS veicoli (id SERIAL PRIMARY KEY, nome TEXT, tipo TEXT, azienda_id INTEGER);
        CREATE TABLE IF NOT EXISTS turni (
            id SERIAL PRIMARY KEY,
            giorno TEXT,
            orario TEXT,
            utente_id INTEGER,
            reparto TEXT,
            veicolo_id INTEGER,
            sostituto_id INTEGER,
            stato TEXT,
            azienda_id INTEGER
        );
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id SERIAL PRIMARY KEY,
            utente_id INTEGER NOT NULL,
            azienda_id INTEGER NOT NULL,
            endpoint TEXT UNIQUE NOT NULL,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS messaggi_chat (
            id SERIAL PRIMARY KEY,
            azienda_id INTEGER NOT NULL,
            reparto TEXT NOT NULL,
            utente_id INTEGER,
            nome_mittente TEXT NOT NULL,
            ruolo_mittente TEXT NOT NULL,
            testo TEXT NOT NULL,
            creato_il TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS audit_log (
            id SERIAL PRIMARY KEY,
            attore_email TEXT NOT NULL,
            azione TEXT NOT NULL,
            azienda_id INTEGER,
            dettagli TEXT,
            creato_il TIMESTAMPTZ DEFAULT NOW()
        );

        ALTER TABLE impostazioni ADD COLUMN IF NOT EXISTS ccnl TEXT DEFAULT 'fipe';
        ALTER TABLE impostazioni ADD COLUMN IF NOT EXISTS santo_patrono TEXT DEFAULT '';
        ALTER TABLE utenti ADD COLUMN IF NOT EXISTS email TEXT;
        ALTER TABLE utenti ADD COLUMN IF NOT EXISTS email_verificata BOOLEAN DEFAULT TRUE;
        ALTER TABLE utenti ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 1;
        ALTER TABLE utenti ADD COLUMN IF NOT EXISTS privacy_accettata_il TIMESTAMPTZ;
        ALTER TABLE utenti ADD COLUMN IF NOT EXISTS termini_versione TEXT;
        ALTER TABLE messaggi_chat ALTER COLUMN utente_id DROP NOT NULL;

        CREATE INDEX IF NOT EXISTS idx_impostazioni_azienda ON impostazioni(azienda_id);
        CREATE INDEX IF NOT EXISTS idx_reparti_azienda ON reparti(azienda_id);
        CREATE INDEX IF NOT EXISTS idx_utenti_azienda ON utenti(azienda_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_utenti_email_unique ON utenti(LOWER(email));
        CREATE INDEX IF NOT EXISTS idx_email_tokens_utente ON email_tokens(utente_id);
        CREATE INDEX IF NOT EXISTS idx_veicoli_azienda ON veicoli(azienda_id);
        CREATE INDEX IF NOT EXISTS idx_turni_azienda_giorno ON turni(azienda_id, giorno);
        CREATE INDEX IF NOT EXISTS idx_turni_utente ON turni(utente_id);
        CREATE INDEX IF NOT EXISTS idx_push_azienda_utente ON push_subscriptions(azienda_id, utente_id);
        CREATE INDEX IF NOT EXISTS idx_chat_azienda_reparto ON messaggi_chat(azienda_id, LOWER(reparto), id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_data ON audit_log(creato_il DESC);
    `;
    await pool.query(queries);
    await migraUtentiEsistenti();
}

async function migraUtentiEsistenti() {
    const res = await pool.query("SELECT id, azienda_id FROM utenti WHERE email IS NULL OR TRIM(email) = ''");
    for (const u of res.rows) {
        const emailProvvisoria = `u${u.id}@locale${u.azienda_id || 1}.local`;
        await pool.query(
            "UPDATE utenti SET email = $1, email_verificata = TRUE, token_version = COALESCE(token_version, 1) WHERE id = $2",
            [emailProvvisoria, u.id]
        );
    }
    await pool.query("UPDATE utenti SET email_verificata = TRUE WHERE email_verificata IS NULL");
    if (res.rows.length > 0) {
        console.log(`✅ Migrati ${res.rows.length} utenti esistenti con email provvisoria.`);
    }
}

// --- HELPER TOKEN & EMAIL INVITO / RESET PASSWORD ---
async function generaTokenEmail(utenteId, tipo, durataMinuti = 60) {
    await pool.query("DELETE FROM email_tokens WHERE utente_id = $1 AND tipo = $2", [utenteId, tipo]);
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const scadenza = new Date(Date.now() + durataMinuti * 60 * 1000);
    await pool.query(
        "INSERT INTO email_tokens (utente_id, token_hash, tipo, scadenza) VALUES ($1, $2, $3, $4)",
        [utenteId, tokenHash, tipo, scadenza]
    );
    return rawToken;
}

async function inviaEmailInvitoAttivazione(req, { utenteId, nome, email, nomeLocale, hasInitialPassword }) {
    const token = await generaTokenEmail(utenteId, 'invito', 48 * 60); // 48 ore
    const link = `${getBaseAppUrl(req)}/?invite_token=${token}`;
    const testoAzione = hasInitialPassword
        ? "Conferma la tua email e imposta la tua password personale cliccando sul pulsante qui sotto:"
        : "Sei stato aggiunto al team. Attiva il tuo account e scegli la tua password personale cliccando sul pulsante qui sotto:";

    return inviaEmailTransazionale({
        to: email,
        subject: `Attiva il tuo account — ${nomeLocale || 'Gestionale Turni'}`,
        html: `
            <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #1f2937;">
                <h2 style="color: #111827;">Ciao ${nome || 'Utente'},</h2>
                <p>${testoAzione}</p>
                <p style="margin: 24px 0;">
                    <a href="${link}" style="background-color: #2563eb; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
                        ✅ Attiva Account e Imposta Password
                    </a>
                </p>
                <p style="font-size: 12px; color: #6b7280;">Il link è valido per 48 ore. Se non riesci a cliccare il pulsante, copia questo indirizzo nel browser:<br>${link}</p>
            </div>
        `
    });
}

function parseCompitiList(repartoStr) {
    if (!repartoStr) return [];
    return String(repartoStr).split(',').map(s => s.trim()).filter(Boolean);
}

// --- HELPER INVIO NOTIFICHE PUSH MIRATE ---
async function inviaNotificaUtenti(utenteIds, aziendaId, title, body, tag = 'turno-notifica') {
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;
    const idsPuliti = [...new Set((utenteIds || []).map(Number).filter(n => !isNaN(n) && n > 0))];
    if (idsPuliti.length === 0) return;

    try {
        const subsRes = await pool.query(
            "SELECT * FROM push_subscriptions WHERE azienda_id = $1 AND utente_id = ANY($2::int[])",
            [Number(aziendaId), idsPuliti]
        );
        if (subsRes.rows.length === 0) return;

        const payload = JSON.stringify({ title, body, tag });
        for (const sub of subsRes.rows) {
            const pushConfig = { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } };
            try {
                await webpush.sendNotification(pushConfig, payload);
            } catch (err) {
                if (err.statusCode === 410 || err.statusCode === 404) {
                    await pool.query("DELETE FROM push_subscriptions WHERE id = $1", [sub.id]);
                } else {
                    console.error("Errore invio push a sub", sub.id, err.message);
                }
            }
        }
    } catch (err) {
        console.error("Errore query invio push:", err.message);
    }
}

async function notificaManagerAzienda(aziendaId, title, body, tag = 'manager-notifica') {
    try {
        const res = await pool.query("SELECT id FROM utenti WHERE azienda_id = $1 AND ruolo = 'manager'", [Number(aziendaId)]);
        await inviaNotificaUtenti(res.rows.map(r => r.id), aziendaId, title, body, tag);
    } catch (err) {
        console.error("Errore notifica manager:", err.message);
    }
}

async function notificaColleghiReparto(aziendaId, repartoTurno, excludeUtenteId, title, body, tag = 'scambio-notifica') {
    if (!repartoTurno) return;
    try {
        const target = String(repartoTurno).trim().toLowerCase();
        const res = await pool.query(
            "SELECT id, reparto FROM utenti WHERE azienda_id = $1 AND ruolo != 'manager' AND id != $2",
            [Number(aziendaId), Number(excludeUtenteId)]
        );
        const destinatari = res.rows
            .filter(u => parseCompitiList(u.reparto).map(c => c.toLowerCase()).includes(target))
            .map(u => u.id);
        await inviaNotificaUtenti(destinatari, aziendaId, title, body, tag);
    } catch (err) {
        console.error("Errore notifica colleghi reparto:", err.message);
    }
}

// --- HELPER CHAT DI REPARTO IN TEMPO REALE (SSE + PUSH + PULIZIA FINE MESE) ---
const chatSseClients = new Set();
let ultimoMeseChatVerificato = '';
let chatCleanupInterval = null;

function getChiaveMeseCorrenteItalia() {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Rome',
        year: 'numeric',
        month: '2-digit'
    }).formatToParts(new Date());
    const year = parts.find(p => p.type === 'year')?.value || '1970';
    const month = parts.find(p => p.type === 'month')?.value || '01';
    return `${year}-${month}`;
}

async function pulisciMessaggiChatMesiPassati(forza = false) {
    try {
        const meseCorrente = getChiaveMeseCorrenteItalia();
        if (!forza && ultimoMeseChatVerificato === meseCorrente) {
            return 0;
        }

        const delRes = await pool.query(
            `DELETE FROM messaggi_chat
             WHERE creato_il < (date_trunc('month', NOW() AT TIME ZONE 'Europe/Rome') AT TIME ZONE 'Europe/Rome')
             RETURNING azienda_id, reparto`
        );

        ultimoMeseChatVerificato = meseCorrente;

        if (delRes.rowCount > 0) {
            console.log(`🧹 Pulizia chat fine mese (${meseCorrente}): eliminati ${delRes.rowCount} messaggi dei mesi precedenti.`);
            const aziendeCoinvolte = new Set(delRes.rows.map(r => Number(r.azienda_id)));
            for (const aid of aziendeCoinvolte) {
                broadcastChatAziendaSse(aid, 'pulizia_mensile', {
                    mese: meseCorrente,
                    eliminati: delRes.rowCount
                });
            }
        }
        return delRes.rowCount || 0;
    } catch (err) {
        console.error("Errore pulizia mensile chat:", err.message);
        return 0;
    }
}

function avviaSchedulerPuliziaMensileChat() {
    pulisciMessaggiChatMesiPassati(true);
    if (chatCleanupInterval) clearInterval(chatCleanupInterval);
    chatCleanupInterval = setInterval(() => {
        pulisciMessaggiChatMesiPassati(false);
    }, 5 * 60 * 1000);
}

async function getCanaliChatUtente(user, aziendaId) {
    const repartiRes = await pool.query(
        "SELECT nome FROM reparti WHERE azienda_id = $1 ORDER BY id ASC",
        [Number(aziendaId)]
    );
    const tuttiReparti = repartiRes.rows.map(r => String(r.nome || '').trim()).filter(Boolean);

    if (user.ruolo === 'manager' || user.isSuperAdmin) {
        return tuttiReparti;
    }

    const compitiUtente = parseCompitiList(user.reparto);
    if (compitiUtente.length === 0) return [];

    const mappaCanonical = new Map(tuttiReparti.map(r => [r.toLowerCase(), r]));
    const canali = [];
    const visti = new Set();

    for (const c of compitiUtente) {
        const key = c.toLowerCase();
        if (mappaCanonical.has(key) && !visti.has(key)) {
            visti.add(key);
            canali.push(mappaCanonical.get(key));
        }
    }
    return canali;
}

function broadcastChatSse(aziendaId, repartoName, eventName, dataObj) {
    const targetAzienda = Number(aziendaId);
    const targetReparto = String(repartoName || '').trim().toLowerCase();
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;

    for (const client of chatSseClients) {
        if (client.aziendaId === targetAzienda && (client.isManager || client.repartiSet.has(targetReparto))) {
            try {
                client.res.write(serialized);
            } catch {
                chatSseClients.delete(client);
            }
        }
    }
}

function broadcastChatAziendaSse(aziendaId, eventName, dataObj) {
    const targetAzienda = Number(aziendaId);
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;

    for (const client of chatSseClients) {
        if (client.aziendaId === targetAzienda) {
            try {
                client.res.write(serialized);
            } catch {
                chatSseClients.delete(client);
            }
        }
    }
}

async function notificaNuovoMessaggioChat(aziendaId, repartoCanonical, mittenteId, nomeMittente, testo) {
    try {
        const target = repartoCanonical.toLowerCase();
        const res = await pool.query(
            "SELECT id, ruolo, reparto FROM utenti WHERE azienda_id = $1 AND id != $2",
            [Number(aziendaId), Number(mittenteId)]
        );
        const destinatari = res.rows
            .filter(u => u.ruolo === 'manager' || parseCompitiList(u.reparto).map(c => c.toLowerCase()).includes(target))
            .map(u => u.id);

        if (destinatari.length === 0) return;
        const anteprima = testo.length > 100 ? `${testo.slice(0, 97)}...` : testo;
        await inviaNotificaUtenti(
            destinatari,
            aziendaId,
            `💬 Chat ${repartoCanonical}`,
            `${nomeMittente}: ${anteprima}`,
            `chat-${target}`
        );
    } catch (err) {
        console.error("Errore notifica push chat:", err.message);
    }
}

// --- HELPER CONTROLLO CONFLITTI, FESTIVITÀ & CALCOLO ORE CCNL ---
function parseIntervalloMinuti(giornoStr, orarioStr) {
    if (!giornoStr || !orarioStr) return null;
    const dateParts = String(giornoStr).split('-').map(Number);
    if (dateParts.length !== 3 || dateParts.some(isNaN)) return null;

    const match = String(orarioStr).match(/(\d{1,2})(?:[:.](\d{2}))?\s*(?:-|–|—|\/|alle|a)\s*(\d{1,2})(?:[:.](\d{2}))?/i);
    if (!match) return null;

    const hInizio = parseInt(match[1], 10);
    const mInizio = parseInt(match[2] || '0', 10);
    const hFine = parseInt(match[3], 10);
    const mFine = parseInt(match[4] || '0', 10);
    if (isNaN(hInizio) || isNaN(hFine)) return null;

    const baseDayMin = Math.floor(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2]) / 60000);
    const minInizio = hInizio * 60 + mInizio;
    let minFine = hFine * 60 + mFine;
    if (minFine <= minInizio) minFine += 24 * 60;

    return {
        minInizio,
        minFine,
        startEpochMin: baseDayMin + minInizio,
        endEpochMin: baseDayMin + minFine,
        durationHours: (minFine - minInizio) / 60
    };
}

function spostaGiornoStr(giornoStr, deltaGiorni) {
    const [anno, mese, day] = giornoStr.split('-').map(Number);
    const d = new Date(Date.UTC(anno, mese - 1, day + deltaGiorni));
    return d.toISOString().split('T')[0];
}

function calcolaPasquaUTC(anno) {
    const a = anno % 19;
    const b = Math.floor(anno / 100);
    const c = anno % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const mese = Math.floor((h + l - 7 * m + 114) / 31);
    const giorno = ((h + l - 7 * m + 114) % 31) + 1;
    return new Date(Date.UTC(anno, mese - 1, giorno));
}

function getTipoGiornoItalia(giornoStr, santoPatronoGGMM = '') {
    const [anno, mese, day] = giornoStr.split('-').map(Number);
    const dataUTC = new Date(Date.UTC(anno, mese - 1, day));
    const mmdd = `${String(mese).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    const festiviFissi = ['01-01', '01-06', '04-25', '05-01', '06-02', '08-15', '11-01', '12-08', '12-25', '12-26'];
    if (festiviFissi.includes(mmdd)) return { isFestivo: true, isDomenica: false };

    if (santoPatronoGGMM && santoPatronoGGMM.includes('/')) {
        const [spGG, spMM] = santoPatronoGGMM.split('/');
        if (spGG && spMM && mmdd === `${spMM.padStart(2, '0')}-${spGG.padStart(2, '0')}`) {
            return { isFestivo: true, isDomenica: false };
        }
    }

    const pasqua = calcolaPasquaUTC(anno);
    const pasquetta = new Date(pasqua.getTime() + 24 * 60 * 60 * 1000);
    if (giornoStr === pasqua.toISOString().split('T')[0] || giornoStr === pasquetta.toISOString().split('T')[0]) {
        return { isFestivo: true, isDomenica: false };
    }

    return { isFestivo: false, isDomenica: dataUTC.getUTCDay() === 0 };
}

function calcolaDettaglioOreTurno(giornoStr, orarioStr, ccnlConfig = CCNL_PRESETS.fipe, santoPatronoGGMM = '') {
    const intervallo = parseIntervalloMinuti(giornoStr, orarioStr);
    if (!intervallo) {
        return { ore_ordinarie: 0, ore_notturne: 0, ore_domenicali: 0, ore_festive: 0, ore_notturne_festive: 0, totale_ore: 0 };
    }

    const startNightMin = (ccnlConfig.notturnoStartHour === 0) ? 0 : (ccnlConfig.notturnoStartHour * 60);
    let minOrdinarie = 0, minNotturne = 0, minDomenicali = 0, minFestive = 0, minNotturneFestive = 0;

    for (let m = intervallo.minInizio; m < intervallo.minFine; m++) {
        const dayOffset = Math.floor(m / 1440);
        const mod = m % 1440;
        const dataCorrente = dayOffset === 0 ? giornoStr : spostaGiornoStr(giornoStr, dayOffset);
        const isNotturno = startNightMin === 0 ? (mod < 6 * 60) : (mod >= startNightMin || mod < 6 * 60);
        const { isFestivo, isDomenica } = getTipoGiornoItalia(dataCorrente, santoPatronoGGMM);

        if (isFestivo) {
            if (isNotturno) minNotturneFestive++;
            else minFestive++;
        } else if (isDomenica) {
            if (isNotturno) minNotturne++;
            else minDomenicali++;
        } else {
            if (isNotturno) minNotturne++;
            else minOrdinarie++;
        }
    }

    const round2 = (n) => Math.round((n / 60) * 100) / 100;
    return {
        ore_ordinarie: round2(minOrdinarie),
        ore_notturne: round2(minNotturne),
        ore_domenicali: round2(minDomenicali),
        ore_festive: round2(minFestive),
        ore_notturne_festive: round2(minNotturneFestive),
        totale_ore: round2(intervallo.minFine - intervallo.minInizio)
    };
}

async function verificaConflittiTurni(aziendaId, candidati, excludeTurnoId = null) {
    const statiAttivi = ['confermato', 'assegnato', 'scambio', 'scambio_proposto'];
    const warningsRiposo = [];

    const impRes = await pool.query("SELECT ccnl FROM impostazioni WHERE azienda_id = $1 LIMIT 1", [aziendaId]);
    const ccnlConfig = getCcnlConfig(impRes.rows[0]?.ccnl);
    const riposoMinimoMinuti = (ccnlConfig.riposoMinimoOre || 11) * 60;

    const utentiRes = await pool.query("SELECT id, nome FROM utenti WHERE azienda_id = $1", [aziendaId]);
    const mappaUtenti = {};
    utentiRes.rows.forEach(u => { mappaUtenti[Number(u.id)] = u.nome; });

    const veicoliRes = await pool.query("SELECT id, nome FROM veicoli WHERE azienda_id = $1", [aziendaId]);
    const mappaVeicoli = {};
    veicoliRes.rows.forEach(v => { mappaVeicoli[Number(v.id)] = v.nome; });

    const tuttiTurniRes = await pool.query(
        `SELECT t.*, u.nome AS nome_proprietario, v.nome AS nome_veicolo
         FROM turni t
         LEFT JOIN utenti u ON t.utente_id = u.id
         LEFT JOIN veicoli v ON t.veicolo_id = v.id
         WHERE t.azienda_id = $1`,
        [aziendaId]
    );

    const turniEsistenti = tuttiTurniRes.rows.filter(t => excludeTurnoId === null || Number(t.id) !== Number(excludeTurnoId));
    const processatiNelBatch = [];

    for (const cand of candidati) {
        const uid = Number(cand.utente_id);
        const vid = cand.veicolo_id ? Number(cand.veicolo_id) : null;
        const nomeDip = mappaUtenti[uid] || 'Il dipendente';
        const intervalloCand = parseIntervalloMinuti(cand.giorno, cand.orario);

        const assenza = turniEsistenti.find(t => Number(t.utente_id) === uid && t.giorno === cand.giorno && t.stato === 'indisponibile');
        if (assenza) {
            return { bloccato: true, message: `❌ Impossibile assegnare il turno il ${cand.giorno}: ${nomeDip} ha segnalato un'assenza/indisponibilità (${assenza.orario || 'Non disponibile'}).` };
        }

        const poolConfronto = [...turniEsistenti, ...processatiNelBatch];
        for (const es of poolConfronto) {
            if (!statiAttivi.includes(es.stato)) continue;
            const intervalloEs = parseIntervalloMinuti(es.giorno, es.orario);

            if (Number(es.utente_id) === uid) {
                if (intervalloCand && intervalloEs) {
                    const siSovrappongono = intervalloCand.startEpochMin < intervalloEs.endEpochMin && intervalloEs.startEpochMin < intervalloCand.endEpochMin;
                    if (siSovrappongono) {
                        return { bloccato: true, message: `❌ Conflitto orario il ${cand.giorno}: ${nomeDip} ha già un turno (${es.giorno} | ${es.orario}${es.reparto ? ` - ${es.reparto}` : ''}) che si sovrappone a ${cand.orario}.` };
                    }

                    let gapMinuti = null;
                    if (intervalloEs.endEpochMin <= intervalloCand.startEpochMin) gapMinuti = intervalloCand.startEpochMin - intervalloEs.endEpochMin;
                    else if (intervalloCand.endEpochMin <= intervalloEs.startEpochMin) gapMinuti = intervalloEs.startEpochMin - intervalloCand.endEpochMin;

                    if (gapMinuti !== null && gapMinuti < riposoMinimoMinuti) {
                        const oreRiposo = (gapMinuti / 60).toFixed(1);
                        warningsRiposo.push(`• ${cand.giorno} (${cand.orario}): per ${nomeDip} passano solo ${oreRiposo} ore di riposo rispetto al turno del ${es.giorno} (${es.orario}) — minimo consigliato ${ccnlConfig.nome}: ${ccnlConfig.riposoMinimoOre} ore.`);
                    }
                } else if (es.giorno === cand.giorno) {
                    return { bloccato: true, message: `❌ Conflitto turno il ${cand.giorno}: ${nomeDip} ha già un turno registrato (${es.orario}).` };
                }
            }

            if (vid && es.veicolo_id && Number(es.veicolo_id) === vid) {
                const nomeMezzo = mappaVeicoli[vid] || es.nome_veicolo || 'Veicolo';
                const altroRider = es.nome_proprietario || mappaUtenti[Number(es.utente_id)] || 'un altro dipendente';
                if (intervalloCand && intervalloEs) {
                    const mezzoSovrapposto = intervalloCand.startEpochMin < intervalloEs.endEpochMin && intervalloEs.startEpochMin < intervalloCand.endEpochMin;
                    if (mezzoSovrapposto) {
                        return { bloccato: true, message: `❌ Conflitto mezzo il ${cand.giorno}: "${nomeMezzo}" è già assegnato a ${altroRider} nella fascia ${es.giorno} | ${es.orario}.` };
                    }
                } else if (es.giorno === cand.giorno) {
                    return { bloccato: true, message: `❌ Conflitto mezzo il ${cand.giorno}: "${nomeMezzo}" è già assegnato a ${altroRider} (${es.orario}).` };
                }
            }
        }

        processatiNelBatch.push({
            giorno: cand.giorno, orario: cand.orario, utente_id: uid, veicolo_id: vid,
            reparto: cand.reparto, stato: 'confermato', nome_proprietario: nomeDip, nome_veicolo: vid ? mappaVeicoli[vid] : null
        });
    }

    return { bloccato: false, warnings: [...new Set(warningsRiposo)] };
}

// --- HEALTHCHECK ---
app.get('/ping', (req, res) => res.status(200).send('OK'));

// --- AUTENTICAZIONE PUBBLICA: LOGIN, RESET PASSWORD, ATTIVAZIONE INVITO ---
app.post('/api/login', checkRateLimit, async (req, res) => {
    try {
        const email = normalizzaEmail(req.body.email);
        const password = String(req.body.password || '');

        if (!email || !password) {
            return res.status(400).json({ success: false, message: "Inserisci email e password." });
        }

        // 1. Accesso Super Admin
        if (safeEqualStrings(email, SUPERADMIN_EMAIL)) {
            if (!safeEqualStrings(password, SUPERADMIN_PASS)) {
                return res.status(401).json({ success: false, message: "Credenziali non valide." });
            }
            const maxAgeMs = 12 * 60 * 60 * 1000;
            setSessionCookie(res, {
                uid: 0, aid: 0, ruolo: 'superadmin', impersonating: false, exp: Date.now() + maxAgeMs
            }, maxAgeMs);

            return res.json({
                success: true,
                utente: { id: 0, nome: 'Super Admin', email: SUPERADMIN_EMAIL, ruolo: 'superadmin', reparto: 'Sistema', azienda_id: 0, isSuperAdmin: true }
            });
        }

        // 2. Accesso Utente Aziendale
        const result = await pool.query(
            "SELECT id, nome, email, ruolo, reparto, password, email_verificata, token_version, azienda_id FROM utenti WHERE LOWER(email) = $1 LIMIT 1",
            [email]
        );
        if (result.rows.length === 0) {
            return res.status(401).json({ success: false, message: "Credenziali non valide." });
        }

        const userRow = result.rows[0];
        const checkPass = verifyPassword(password, userRow.password);
        if (!checkPass.valid) {
            return res.status(401).json({ success: false, message: "Credenziali non valide." });
        }

        if (EMAIL_ENABLED && userRow.email_verificata === false) {
            return res.status(403).json({
                success: false,
                needsVerification: true,
                message: "Account non ancora attivato: controlla la tua casella email e clicca sul link di attivazione."
            });
        }

        if (checkPass.needsUpgrade) {
            await pool.query("UPDATE utenti SET password = $1 WHERE id = $2", [hashPassword(password), userRow.id]);
        }

        const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
        setSessionCookie(res, {
            uid: userRow.id,
            aid: userRow.azienda_id,
            ruolo: userRow.ruolo,
            tv: Number(userRow.token_version || 1),
            exp: Date.now() + maxAgeMs
        }, maxAgeMs);

        res.json({
            success: true,
            utente: {
                id: userRow.id,
                nome: userRow.nome,
                email: userRow.email,
                ruolo: userRow.ruolo,
                reparto: userRow.reparto,
                azienda_id: userRow.azienda_id,
                isSuperAdmin: false
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/password-dimenticata', checkRateLimit, async (req, res) => {
    try {
        const email = normalizzaEmail(req.body.email);
        const msgGenerico = "Se l'indirizzo email è registrato, riceverai entro pochi minuti un link per reimpostare la password.";

        if (!isValidEmail(email)) {
            return res.json({ success: true, message: msgGenerico });
        }

        const uRes = await pool.query("SELECT id, nome, email FROM utenti WHERE LOWER(email) = $1 LIMIT 1", [email]);
        if (uRes.rows.length > 0) {
            const u = uRes.rows[0];
            const token = await generaTokenEmail(u.id, 'reset_password', 60); // 60 minuti
            const link = `${getBaseAppUrl(req)}/?reset_token=${token}`;

            await inviaEmailTransazionale({
                to: u.email,
                subject: "Reimposta la tua password — Gestionale Turni",
                html: `
                    <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; color: #1f2937;">
                        <h2 style="color: #111827;">Ciao ${u.nome || 'Utente'},</h2>
                        <p>Abbiamo ricevuto una richiesta per reimpostare la password del tuo account.</p>
                        <p style="margin: 24px 0;">
                            <a href="${link}" style="background-color: #2563eb; color: #ffffff; padding: 12px 20px; text-decoration: none; border-radius: 8px; font-weight: bold; display: inline-block;">
                                🔑 Scegli Nuova Password
                            </a>
                        </p>
                        <p style="font-size: 12px; color: #6b7280;">Il link scade tra 60 minuti. Se non hai richiesto tu il reset, ignora questa email: la tua password attuale resterà invariata.<br><br>Link diretto: ${link}</p>
                    </div>
                `
            });
        }

        res.json({ success: true, message: msgGenerico });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/reinvia-verifica', checkRateLimit, async (req, res) => {
    try {
        const email = normalizzaEmail(req.body.email);
        const msgGenerico = "Se l'account è in attesa di attivazione, abbiamo inviato un nuovo link alla tua casella email.";
        if (!isValidEmail(email)) return res.json({ success: true, message: msgGenerico });

        const uRes = await pool.query(
            `SELECT u.id, u.nome, u.email, u.email_verificata, a.nome_locale
             FROM utenti u LEFT JOIN aziende a ON a.id = u.azienda_id
             WHERE LOWER(u.email) = $1 LIMIT 1`,
            [email]
        );
        if (uRes.rows.length > 0 && uRes.rows[0].email_verificata === false) {
            const u = uRes.rows[0];
            await inviaEmailInvitoAttivazione(req, {
                utenteId: u.id,
                nome: u.nome,
                email: u.email,
                nomeLocale: u.nome_locale,
                hasInitialPassword: false
            });
        }
        res.json({ success: true, message: msgGenerico });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const TERMINI_VERSIONE_CORRENTE = '2026-12-18';

app.post('/api/reimposta-password', checkRateLimit, async (req, res) => {
    const client = await pool.connect();
    try {
        const token = String(req.body.token || '').trim();
        const nuovaPassword = String(req.body.nuova_password || '');
        const accettaPrivacy = req.body.accetta_privacy === true;

        if (!token) return res.status(400).json({ success: false, message: "Token mancante." });
        if (nuovaPassword.length < 8) return res.status(400).json({ success: false, message: "La password deve avere almeno 8 caratteri." });

        const tokenHash = crypto.createHash('sha256').update(token).digest('hex');

        await client.query('BEGIN');
        const tokRes = await client.query(
            "SELECT id, utente_id, tipo FROM email_tokens WHERE token_hash = $1 AND scadenza > NOW() LIMIT 1",
            [tokenHash]
        );
        if (tokRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: "Il link è scaduto o è già stato utilizzato." });
        }

        const { utente_id: utenteId, tipo: tipoToken } = tokRes.rows[0];
        if (tipoToken === 'attivazione' && !accettaPrivacy) {
            await client.query('ROLLBACK');
            return res.status(400).json({ success: false, message: "Devi confermare la presa visione dell'Informativa Privacy e l'accettazione dei Termini di Servizio/DPA." });
        }

        const uRes = await client.query(
            "SELECT id, nome, email, ruolo, reparto, token_version, azienda_id FROM utenti WHERE id = $1 LIMIT 1",
            [utenteId]
        );
        if (uRes.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, message: "Utente non trovato." });
        }

        const userRow = uRes.rows[0];
        const nextVersion = Number(userRow.token_version || 1) + 1;

        if (accettaPrivacy) {
            await client.query(
                "UPDATE utenti SET password = $1, email_verificata = TRUE, token_version = $2, privacy_accettata_il = NOW(), termini_versione = $3 WHERE id = $4",
                [hashPassword(nuovaPassword), nextVersion, TERMINI_VERSIONE_CORRENTE, utenteId]
            );
        } else {
            await client.query(
                "UPDATE utenti SET password = $1, email_verificata = TRUE, token_version = $2 WHERE id = $3",
                [hashPassword(nuovaPassword), nextVersion, utenteId]
            );
        }
        await client.query("DELETE FROM email_tokens WHERE utente_id = $1", [utenteId]);
        await client.query('COMMIT');

        const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
        setSessionCookie(res, {
            uid: userRow.id,
            aid: userRow.azienda_id,
            ruolo: userRow.ruolo,
            tv: nextVersion,
            exp: Date.now() + maxAgeMs
        }, maxAgeMs);

        res.json({
            success: true,
            utente: {
                id: userRow.id,
                nome: userRow.nome,
                email: userRow.email,
                ruolo: userRow.ruolo,
                reparto: userRow.reparto,
                azienda_id: userRow.azienda_id,
                isSuperAdmin: false
            }
        });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.post('/api/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ success: true });
});

// --- MIDDLEWARE DI SICUREZZA MULTI-TENANT & VERIFICA COOKIE HTTPONLY ---
function requireManager(req, res, next) {
    if (!req.user || (req.user.ruolo !== 'manager' && req.user.ruolo !== 'superadmin')) {
        return res.status(403).json({ success: false, error: "Operazione riservata al Titolare / Manager." });
    }
    next();
}

const PUBLIC_API_PATHS = ['/login', '/logout', '/password-dimenticata', '/reimposta-password', '/reinvia-verifica'];

app.use('/api', async (req, res, next) => {
    if (PUBLIC_API_PATHS.includes(req.path)) return next();

    const cookies = parseCookies(req);
    const payload = verifySessionToken(cookies[SESSION_COOKIE_NAME]);
    if (!payload) {
        return res.status(401).json({ error: "Sessione non valida o scaduta. Effettua l'accesso." });
    }

    if (payload.ruolo === 'superadmin') {
        req.user = {
            id: 0,
            nome: 'Super Admin',
            email: SUPERADMIN_EMAIL,
            ruolo: payload.impersonating ? 'manager' : 'superadmin',
            isSuperAdmin: true,
            impersonating: Boolean(payload.impersonating),
            azienda_id: Number(payload.aid || 0)
        };
        req.azienda_id = Number(payload.aid || 0);
        return next();
    }

    if (req.path.startsWith('/superadmin')) {
        return res.status(403).json({ error: "Accesso negato: privilegi Super Admin richiesti." });
    }

    try {
        const uRes = await pool.query(
            "SELECT id, nome, email, ruolo, reparto, token_version, azienda_id FROM utenti WHERE id = $1 AND azienda_id = $2 LIMIT 1",
            [Number(payload.uid), Number(payload.aid)]
        );
        if (uRes.rows.length === 0 || Number(uRes.rows[0].token_version || 1) !== Number(payload.tv || 1)) {
            clearSessionCookie(res);
            return res.status(401).json({ error: "Sessione revocata. Effettua nuovamente l'accesso." });
        }

        const u = uRes.rows[0];
        req.azienda_id = Number(u.azienda_id);
        req.user = {
            id: Number(u.id),
            nome: u.nome,
            email: u.email,
            ruolo: u.ruolo,
            reparto: u.reparto,
            azienda_id: Number(u.azienda_id),
            isSuperAdmin: false,
            impersonating: false
        };
        next();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/me', async (req, res) => {
    res.json({ authenticated: true, utente: req.user });
});

app.put('/api/me/password', async (req, res) => {
    try {
        if (req.user.isSuperAdmin) {
            return res.status(400).json({ success: false, message: "La password del Super Admin si modifica dalle variabili d'ambiente del server." });
        }
        const { password_attuale, nuova_password } = req.body;
        if (!nuova_password || String(nuova_password).length < 8) {
            return res.status(400).json({ success: false, message: "La nuova password deve avere almeno 8 caratteri." });
        }

        const uRes = await pool.query("SELECT password, token_version FROM utenti WHERE id = $1 AND azienda_id = $2", [req.user.id, req.azienda_id]);
        if (uRes.rows.length === 0) return res.status(404).json({ success: false, message: "Utente non trovato." });

        const check = verifyPassword(password_attuale, uRes.rows[0].password);
        if (!check.valid) return res.status(400).json({ success: false, message: "La password attuale non è corretta." });

        const nextVersion = Number(uRes.rows[0].token_version || 1) + 1;
        await pool.query("UPDATE utenti SET password = $1, token_version = $2 WHERE id = $3", [hashPassword(nuova_password), nextVersion, req.user.id]);

        const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
        setSessionCookie(res, {
            uid: req.user.id, aid: req.azienda_id, ruolo: req.user.ruolo, tv: nextVersion, exp: Date.now() + maxAgeMs
        }, maxAgeMs);

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- API NOTIFICHE PUSH ---
app.get('/api/push/vapid-public-key', (req, res) => {
    if (!VAPID_PUBLIC_KEY) return res.status(503).json({ error: "Chiavi VAPID non configurate sul server." });
    res.json({ publicKey: VAPID_PUBLIC_KEY });
});

app.post('/api/push/check', async (req, res) => {
    try {
        const { endpoint } = req.body;
        if (!endpoint || req.user.id <= 0) return res.json({ active: false });
        const result = await pool.query(
            "SELECT id FROM push_subscriptions WHERE utente_id = $1 AND azienda_id = $2 AND endpoint = $3 LIMIT 1",
            [req.user.id, req.azienda_id, endpoint]
        );
        res.json({ active: result.rows.length > 0 });
    } catch {
        res.json({ active: false });
    }
});

app.post('/api/push/subscribe', async (req, res) => {
    try {
        const { subscription } = req.body;
        if (!subscription || !subscription.endpoint || !subscription.keys || req.user.id <= 0) {
            return res.status(400).json({ success: false, message: "Dati subscription non validi." });
        }
        await pool.query(
            `INSERT INTO push_subscriptions (utente_id, azienda_id, endpoint, p256dh, auth)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (endpoint) DO UPDATE
             SET utente_id = EXCLUDED.utente_id, azienda_id = EXCLUDED.azienda_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
            [req.user.id, req.azienda_id, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth]
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/push/unsubscribe', async (req, res) => {
    try {
        const { endpoint } = req.body;
        if (endpoint) {
            await pool.query("DELETE FROM push_subscriptions WHERE utente_id = $1 AND azienda_id = $2 AND endpoint = $3", [req.user.id, req.azienda_id, endpoint]);
        } else {
            await pool.query("DELETE FROM push_subscriptions WHERE utente_id = $1 AND azienda_id = $2", [req.user.id, req.azienda_id]);
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- API CHAT DI REPARTO IN TEMPO REALE ---
app.get('/api/chat/canali', async (req, res) => {
    try {
        if (!req.azienda_id) return res.json({ canali: [] });
        await pulisciMessaggiChatMesiPassati(false);
        const canali = await getCanaliChatUtente(req.user, req.azienda_id);
        res.json({ canali });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/chat/stream', async (req, res) => {
    try {
        if (!req.azienda_id) return res.status(403).end();

        const canali = await getCanaliChatUtente(req.user, req.azienda_id);
        const isManager = req.user.ruolo === 'manager' || req.user.isSuperAdmin;

        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const clientEntry = {
            res,
            aziendaId: Number(req.azienda_id),
            userId: Number(req.user.id),
            isManager,
            repartiSet: new Set(canali.map(c => c.toLowerCase()))
        };
        chatSseClients.add(clientEntry);

        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

        const heartbeat = setInterval(() => {
            try {
                res.write(`: ping\n\n`);
            } catch {
                clearInterval(heartbeat);
                chatSseClients.delete(clientEntry);
            }
        }, 25000);

        req.on('close', () => {
            clearInterval(heartbeat);
            chatSseClients.delete(clientEntry);
        });
    } catch {
        res.status(500).end();
    }
});

app.get('/api/chat/messaggi', async (req, res) => {
    try {
        const repartoReq = String(req.query.reparto || '').trim();
        if (!repartoReq) return res.status(400).json({ success: false, message: "Specifica il reparto." });

        await pulisciMessaggiChatMesiPassati(false);

        const canali = await getCanaliChatUtente(req.user, req.azienda_id);
        const canonical = canali.find(c => c.toLowerCase() === repartoReq.toLowerCase());
        if (!canonical) {
            return res.status(403).json({ success: false, message: "Non hai accesso alla chat di questo reparto." });
        }

        const result = await pool.query(
            `SELECT id, reparto, utente_id, nome_mittente, ruolo_mittente, testo, creato_il
             FROM messaggi_chat
             WHERE azienda_id = $1
               AND LOWER(reparto) = LOWER($2)
               AND creato_il >= (date_trunc('month', NOW() AT TIME ZONE 'Europe/Rome') AT TIME ZONE 'Europe/Rome')
             ORDER BY id DESC
             LIMIT 100`,
            [req.azienda_id, canonical]
        );

        res.json({ reparto: canonical, messaggi: result.rows.reverse() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/chat/messaggi', async (req, res) => {
    try {
        const repartoReq = String(req.body.reparto || '').trim();
        const testo = String(req.body.testo || '').trim();

        if (!repartoReq) return res.status(400).json({ success: false, message: "Seleziona un reparto." });
        if (!testo) return res.status(400).json({ success: false, message: "Il messaggio non può essere vuoto." });
        if (testo.length > 1000) return res.status(400).json({ success: false, message: "Messaggio troppo lungo (massimo 1000 caratteri)." });

        await pulisciMessaggiChatMesiPassati(false);

        const canali = await getCanaliChatUtente(req.user, req.azienda_id);
        const canonical = canali.find(c => c.toLowerCase() === repartoReq.toLowerCase());
        if (!canonical) {
            return res.status(403).json({ success: false, message: "Non sei abilitato a scrivere in questo reparto." });
        }

        const ins = await pool.query(
            `INSERT INTO messaggi_chat (azienda_id, reparto, utente_id, nome_mittente, ruolo_mittente, testo)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, reparto, utente_id, nome_mittente, ruolo_mittente, testo, creato_il`,
            [req.azienda_id, canonical, Number(req.user.id), req.user.nome, req.user.ruolo, testo]
        );

        const msgSalvato = ins.rows[0];
        broadcastChatSse(req.azienda_id, canonical, 'messaggio', msgSalvato);
        await notificaNuovoMessaggioChat(req.azienda_id, canonical, req.user.id, req.user.nome, testo);

        res.json({ success: true, messaggio: msgSalvato });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/chat/messaggi/:id', async (req, res) => {
    try {
        const msgId = parseInt(req.params.id, 10);
        if (isNaN(msgId)) return res.status(400).json({ success: false, message: "ID non valido." });

        const msgRes = await pool.query(
            "SELECT id, reparto, utente_id FROM messaggi_chat WHERE id = $1 AND azienda_id = $2",
            [msgId, req.azienda_id]
        );
        if (msgRes.rows.length === 0) return res.status(404).json({ success: false, message: "Messaggio non trovato." });

        const msg = msgRes.rows[0];
        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        if (!isManagerOrSA && Number(msg.utente_id) !== Number(req.user.id)) {
            return res.status(403).json({ success: false, message: "Puoi eliminare solo i tuoi messaggi." });
        }

        await pool.query("DELETE FROM messaggi_chat WHERE id = $1 AND azienda_id = $2", [msgId, req.azienda_id]);
        broadcastChatSse(req.azienda_id, msg.reparto, 'elimina', { id: msgId, reparto: msg.reparto });

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- API SUPER ADMIN ---
app.get('/api/superadmin/aziende', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    try {
        const query = `
            SELECT
                a.id,
                a.nome_locale,
                i.emoji_business,
                (SELECT u.email FROM utenti u WHERE u.azienda_id = a.id AND u.ruolo = 'manager' ORDER BY u.id ASC LIMIT 1) AS email_titolare,
                (SELECT COUNT(*)::int FROM utenti u WHERE u.azienda_id = a.id) AS totale_utenti,
                (SELECT COUNT(*)::int FROM turni t WHERE t.azienda_id = a.id) AS totale_turni
            FROM aziende a
            LEFT JOIN impostazioni i ON i.azienda_id = a.id
            ORDER BY a.id ASC
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/superadmin/aziende', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    const client = await pool.connect();
    try {
        const { codice, nome_locale, emoji_business, email_titolare, password_titolare } = req.body;
        const codiceNum = parseInt(codice, 10);
        const emailClean = normalizzaEmail(email_titolare);

        if (isNaN(codiceNum) || codiceNum <= 0) return res.json({ success: false, message: "Il codice attività deve essere un numero maggiore di 0." });
        if (!nome_locale || !nome_locale.trim()) return res.json({ success: false, message: "Inserisci il nome dell'attività." });
        if (!isValidEmail(emailClean)) return res.json({ success: false, message: "Inserisci un'email valida per il Titolare." });
        if (!EMAIL_ENABLED && (!password_titolare || String(password_titolare).length < 8)) {
            return res.json({ success: false, message: "La password del Titolare deve avere almeno 8 caratteri." });
        }
        if (password_titolare && String(password_titolare).length < 8) {
            return res.json({ success: false, message: "La password deve avere almeno 8 caratteri." });
        }

        await client.query('BEGIN');
        const esistente = await client.query("SELECT id FROM aziende WHERE id = $1", [codiceNum]);
        if (esistente.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.json({ success: false, message: `Il codice #${codiceNum} è già assegnato!` });
        }
        const emailDup = await client.query("SELECT id FROM utenti WHERE LOWER(email) = $1", [emailClean]);
        if (emailDup.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.json({ success: false, message: "Questa email è già registrata nel sistema." });
        }

        const nomePulito = nome_locale.trim();
        const emojiPulita = (emoji_business && emoji_business.trim()) ? emoji_business.trim() : '🏢';
        const hasInitialPass = Boolean(password_titolare);
        const passHash = hashPassword(hasInitialPass ? password_titolare : crypto.randomBytes(24).toString('hex'));

        await client.query("INSERT INTO aziende (id, nome_locale) VALUES ($1, $2)", [codiceNum, nomePulito]);
        await client.query("SELECT setval(pg_get_serial_sequence('aziende', 'id'), COALESCE((SELECT MAX(id) FROM aziende), 1), true)");
        await client.query("INSERT INTO impostazioni (nome_business, emoji_business, ccnl, santo_patrono, azienda_id) VALUES ($1, $2, 'fipe', '', $3)", [nomePulito, emojiPulita, codiceNum]);
        const insTit = await client.query(
            "INSERT INTO utenti (nome, email, ruolo, reparto, password, email_verificata, azienda_id) VALUES ('Titolare', $1, 'manager', 'Tutti', $2, $3, $4) RETURNING id",
            [emailClean, passHash, hasInitialPass, codiceNum]
        );

        await client.query('COMMIT');

        let mailRes = { sent: false };
        if (!hasInitialPass || EMAIL_ENABLED) {
            mailRes = await inviaEmailInvitoAttivazione(req, {
                utenteId: insTit.rows[0].id,
                nome: 'Titolare',
                email: emailClean,
                nomeLocale: nomePulito,
                hasInitialPassword: hasInitialPass
            });
        }

        res.json({ success: true, emailSent: Boolean(mailRes.sent), emailError: mailRes.error || null });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.put('/api/superadmin/aziende/:id/codice', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    const vecchioCodice = parseInt(req.params.id, 10);
    const nuovoCodice = parseInt(req.body.nuovo_codice, 10);
    if (isNaN(vecchioCodice) || isNaN(nuovoCodice) || nuovoCodice <= 0 || vecchioCodice === nuovoCodice) {
        return res.json({ success: false, message: "Nuovo codice non valido." });
    }
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const oldCheck = await client.query("SELECT id FROM aziende WHERE id = $1", [vecchioCodice]);
        const newCheck = await client.query("SELECT id FROM aziende WHERE id = $1", [nuovoCodice]);
        if (oldCheck.rows.length === 0 || newCheck.rows.length > 0) {
            await client.query('ROLLBACK');
            return res.json({ success: false, message: "Operazione non possibile: codice inesistente o già occupato." });
        }
        await client.query("UPDATE aziende SET id = $1 WHERE id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE impostazioni SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE reparti SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE utenti SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE veicoli SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE turni SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE push_subscriptions SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("UPDATE messaggi_chat SET azienda_id = $1 WHERE azienda_id = $2", [nuovoCodice, vecchioCodice]);
        await client.query("SELECT setval(pg_get_serial_sequence('aziende', 'id'), COALESCE((SELECT MAX(id) FROM aziende), 1), true)");
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

app.delete('/api/superadmin/aziende/:id', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    const client = await pool.connect();
    try {
        const idNum = parseInt(req.params.id, 10);
        await client.query('BEGIN');
        await client.query("DELETE FROM email_tokens WHERE utente_id IN (SELECT id FROM utenti WHERE azienda_id = $1)", [idNum]);
        await client.query("DELETE FROM push_subscriptions WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM messaggi_chat WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM turni WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM veicoli WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM reparti WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM utenti WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM impostazioni WHERE azienda_id = $1", [idNum]);
        await client.query("DELETE FROM aziende WHERE id = $1", [idNum]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

async function registraAuditLog(attoreEmail, azione, aziendaId = null, dettagli = '') {
    try {
        await pool.query(
            "INSERT INTO audit_log (attore_email, azione, azienda_id, dettagli) VALUES ($1, $2, $3, $4)",
            [String(attoreEmail || 'system'), String(azione), aziendaId, String(dettagli || '')]
        );
        await pool.query("DELETE FROM audit_log WHERE creato_il < NOW() - INTERVAL '12 months'");
    } catch (err) {
        console.error("⚠️ Errore scrittura audit_log:", err.message);
    }
}

app.post('/api/superadmin/accedi-azienda/:id', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    try {
        const idNum = parseInt(req.params.id, 10);
        const azRes = await pool.query("SELECT id, nome_locale FROM aziende WHERE id = $1", [idNum]);
        if (azRes.rows.length === 0) return res.json({ success: false, message: "Attività non trovata." });

        await registraAuditLog(
            SUPERADMIN_EMAIL,
            'SUPERADMIN_ACCESSO_AZIENDA',
            idNum,
            `Accesso amministrativo di supporto a "${azRes.rows[0].nome_locale}"`
        );

        const maxAgeMs = 12 * 60 * 60 * 1000;
        setSessionCookie(res, {
            uid: 0, aid: idNum, ruolo: 'superadmin', impersonating: true, exp: Date.now() + maxAgeMs
        }, maxAgeMs);

        res.json({
            success: true,
            azienda: azRes.rows[0],
            utente: { id: 0, nome: 'Super Admin (Titolare)', email: SUPERADMIN_EMAIL, ruolo: 'manager', isSuperAdmin: true, impersonating: true, azienda_id: idNum }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/superadmin/torna', async (req, res) => {
    if (!req.user.isSuperAdmin) return res.status(403).json({ error: "Accesso negato." });
    const maxAgeMs = 12 * 60 * 60 * 1000;
    setSessionCookie(res, {
        uid: 0, aid: 0, ruolo: 'superadmin', impersonating: false, exp: Date.now() + maxAgeMs
    }, maxAgeMs);
    res.json({ success: true });
});

// --- API GDPR SELF-SERVICE (EXPORT & CANCELLAZIONE DEFINITIVA AZIENDA) ---
app.get('/api/azienda/export-gdpr', requireManager, async (req, res) => {
    try {
        const aid = req.azienda_id;
        const [azienda, impostazioni, reparti, utenti, veicoli, turni, messaggiChat] = await Promise.all([
            pool.query("SELECT * FROM aziende WHERE id = $1", [aid]),
            pool.query("SELECT * FROM impostazioni WHERE azienda_id = $1", [aid]),
            pool.query("SELECT * FROM reparti WHERE azienda_id = $1", [aid]),
            pool.query("SELECT id, nome, email, ruolo, reparto, email_verificata, privacy_accettata_il, termini_versione FROM utenti WHERE azienda_id = $1", [aid]),
            pool.query("SELECT * FROM veicoli WHERE azienda_id = $1", [aid]),
            pool.query("SELECT * FROM turni WHERE azienda_id = $1 ORDER BY giorno ASC", [aid]),
            pool.query("SELECT id, reparto, utente_id, nome_mittente, ruolo_mittente, testo, creato_il FROM messaggi_chat WHERE azienda_id = $1 ORDER BY id ASC", [aid])
        ]);

        const payload = {
            esportato_il: new Date().toISOString(),
            azienda: azienda.rows[0] || null,
            impostazioni: impostazioni.rows[0] || null,
            reparti: reparti.rows,
            utenti: utenti.rows,
            veicoli: veicoli.rows,
            turni: turni.rows,
            messaggi_chat: messaggiChat.rows
        };

        res.setHeader('Content-Disposition', `attachment; filename="export_gdpr_azienda_${aid}.json"`);
        res.json(payload);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/azienda/elimina-gdpr', requireManager, async (req, res) => {
    if (req.user.isSuperAdmin) {
        return res.status(400).json({ success: false, message: "Usa la console Super Admin per eliminare l'attività." });
    }
    const client = await pool.connect();
    try {
        const { password } = req.body;
        const uRes = await pool.query("SELECT password FROM utenti WHERE id = $1 AND azienda_id = $2", [req.user.id, req.azienda_id]);
        if (uRes.rows.length === 0 || !verifyPassword(password, uRes.rows[0].password).valid) {
            return res.status(403).json({ success: false, message: "Password non corretta. Cancellazione annullata." });
        }

        await client.query('BEGIN');
        await client.query("DELETE FROM email_tokens WHERE utente_id IN (SELECT id FROM utenti WHERE azienda_id = $1)", [req.azienda_id]);
        await client.query("DELETE FROM push_subscriptions WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM messaggi_chat WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM turni WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM veicoli WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM reparti WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM utenti WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM impostazioni WHERE azienda_id = $1", [req.azienda_id]);
        await client.query("DELETE FROM aziende WHERE id = $1", [req.azienda_id]);
        await client.query('COMMIT');

        clearSessionCookie(res);
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// --- API IMPOSTAZIONI ---
app.get('/api/impostazioni', async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM impostazioni WHERE azienda_id = $1 LIMIT 1", [req.azienda_id]);
        const row = result.rows[0] || {};
        const ccnlConfig = getCcnlConfig(row.ccnl);
        res.json({ ...row, ccnl: ccnlConfig.codice, ccnl_info: ccnlConfig, santo_patrono: row.santo_patrono || '' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/impostazioni', requireManager, async (req, res) => {
    try {
        const { nome_business, emoji_business, ccnl, santo_patrono } = req.body;
        const ccnlConfig = getCcnlConfig(ccnl);
        const santoPatronoPulito = normalizzaSantoPatrono(santo_patrono);

        const existing = await pool.query("SELECT id FROM impostazioni WHERE azienda_id = $1 LIMIT 1", [req.azienda_id]);
        if (existing.rows.length > 0) {
            await pool.query(
                "UPDATE impostazioni SET nome_business = $1, emoji_business = $2, ccnl = $3, santo_patrono = $4 WHERE azienda_id = $5",
                [nome_business, emoji_business, ccnlConfig.codice, santoPatronoPulito, req.azienda_id]
            );
        } else {
            await pool.query(
                "INSERT INTO impostazioni (nome_business, emoji_business, ccnl, santo_patrono, azienda_id) VALUES ($1, $2, $3, $4, $5)",
                [nome_business, emoji_business, ccnlConfig.codice, santoPatronoPulito, req.azienda_id]
            );
        }
        await pool.query("UPDATE aziende SET nome_locale = $1 WHERE id = $2", [nome_business, req.azienda_id]);
        res.json({ success: true, ccnl: ccnlConfig.codice, santo_patrono: santoPatronoPulito });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- API REPARTI ---
app.get('/api/reparti', async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM reparti WHERE azienda_id = $1 ORDER BY id ASC", [req.azienda_id]);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/reparti', requireManager, async (req, res) => {
    try {
        await pool.query("INSERT INTO reparti (nome, richiede_veicolo, azienda_id) VALUES ($1, $2, $3)", [(req.body.nome || '').trim(), Boolean(req.body.richiede_veicolo), req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/reparti/:id/veicolo', requireManager, async (req, res) => {
    try {
        await pool.query("UPDATE reparti SET richiede_veicolo = $1 WHERE id = $2 AND azienda_id = $3", [Boolean(req.body.richiede_veicolo), req.params.id, req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/reparti/:id', requireManager, async (req, res) => {
    try {
        const repRes = await pool.query("SELECT nome FROM reparti WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        await pool.query("DELETE FROM reparti WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (repRes.rows[0]?.nome) {
            await pool.query("DELETE FROM messaggi_chat WHERE azienda_id = $1 AND LOWER(reparto) = LOWER($2)", [req.azienda_id, repRes.rows[0].nome]);
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- API UTENTI (CON INVITO EMAIL & VERIFICA) ---
app.get('/api/utenti', async (req, res) => {
    try {
        const isManager = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        const query = isManager
            ? "SELECT id, nome, email, ruolo, reparto, email_verificata FROM utenti WHERE azienda_id = $1 ORDER BY id ASC"
            : "SELECT id, nome, ruolo, reparto FROM utenti WHERE azienda_id = $1 ORDER BY id ASC";
        const result = await pool.query(query, [req.azienda_id]);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/utenti', requireManager, async (req, res) => {
    try {
        const { nome, email, ruolo, reparto, reparti, password } = req.body;
        const emailClean = normalizzaEmail(email);
        const nomeClean = (nome || '').trim();
        if (!nomeClean) return res.status(400).json({ success: false, message: "Inserisci nome e cognome." });
        if (!isValidEmail(emailClean)) return res.status(400).json({ success: false, message: "Inserisci un'email valida." });

        const hasInitialPass = Boolean(password && String(password).trim().length > 0);
        if (!EMAIL_ENABLED && (!hasInitialPass || String(password).length < 8)) {
            return res.status(400).json({ success: false, message: "La password deve avere almeno 8 caratteri." });
        }
        if (hasInitialPass && String(password).length < 8) {
            return res.status(400).json({ success: false, message: "Se inserisci una password iniziale, deve avere almeno 8 caratteri." });
        }

        const dup = await pool.query("SELECT id FROM utenti WHERE LOWER(email) = $1", [emailClean]);
        if (dup.rows.length > 0) return res.status(400).json({ success: false, message: "Questa email è già in uso." });

        const repartoFinale = Array.isArray(reparti) && reparti.length > 0
            ? reparti.map(r => String(r).trim()).filter(Boolean).join(', ')
            : (reparto || '').trim();
        const ruoloSafe = ruolo === 'manager' ? 'manager' : 'staff';

        const passHash = hashPassword(hasInitialPass ? password : crypto.randomBytes(24).toString('hex'));
        const emailVerificata = hasInitialPass && !EMAIL_ENABLED ? true : !EMAIL_ENABLED;

        const ins = await pool.query(
            "INSERT INTO utenti (nome, email, ruolo, reparto, password, email_verificata, azienda_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
            [nomeClean, emailClean, ruoloSafe, repartoFinale, passHash, emailVerificata, req.azienda_id]
        );

        const azRes = await pool.query("SELECT nome_locale FROM aziende WHERE id = $1", [req.azienda_id]);
        const mailRes = await inviaEmailInvitoAttivazione(req, {
            utenteId: ins.rows[0].id,
            nome: nomeClean,
            email: emailClean,
            nomeLocale: azRes.rows[0]?.nome_locale,
            hasInitialPassword: hasInitialPass
        });

        res.json({
            success: true,
            emailAttempted: true,
            emailSent: Boolean(mailRes.sent),
            emailError: mailRes.error || null
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/utenti/:id/reinvia-invito', requireManager, async (req, res) => {
    try {
        const uRes = await pool.query(
            `SELECT u.id, u.nome, u.email, a.nome_locale
             FROM utenti u LEFT JOIN aziende a ON a.id = u.azienda_id
             WHERE u.id = $1 AND u.azienda_id = $2`,
            [req.params.id, req.azienda_id]
        );
        if (uRes.rows.length === 0) return res.status(404).json({ success: false, message: "Utente non trovato." });
        const u = uRes.rows[0];
        if (!isValidEmail(u.email) || u.email.endsWith('.local')) {
            return res.status(400).json({ success: false, message: "Imposta prima un'email reale valida per questo dipendente." });
        }

        const mailRes = await inviaEmailInvitoAttivazione(req, {
            utenteId: u.id,
            nome: u.nome,
            email: u.email,
            nomeLocale: u.nome_locale,
            hasInitialPassword: false
        });

        res.json({
            success: true,
            sent: Boolean(mailRes.sent),
            simulated: Boolean(mailRes.simulated),
            error: mailRes.error || null
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/utenti/:id/reparti', requireManager, async (req, res) => {
    try {
        const { reparti, reparto, email } = req.body;
        const repartoFinale = Array.isArray(reparti)
            ? reparti.map(r => String(r).trim()).filter(Boolean).join(', ')
            : (reparto || '').trim();

        let emailAttempted = false;
        let emailSent = false;
        let emailError = null;

        if (email !== undefined) {
            const emailClean = normalizzaEmail(email);
            if (!isValidEmail(emailClean)) return res.status(400).json({ success: false, message: "Email non valida." });
            const dup = await pool.query("SELECT id FROM utenti WHERE LOWER(email) = $1 AND id != $2", [emailClean, req.params.id]);
            if (dup.rows.length > 0) return res.status(400).json({ success: false, message: "Email già in uso da un altro utente." });

            const curRes = await pool.query("SELECT nome, email FROM utenti WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
            const emailCambiata = curRes.rows[0] && normalizzaEmail(curRes.rows[0].email) !== emailClean;

            await pool.query(
                "UPDATE utenti SET reparto = $1, email = $2, email_verificata = CASE WHEN $3 THEN $4 ELSE email_verificata END WHERE id = $5 AND azienda_id = $6",
                [repartoFinale, emailClean, emailCambiata, !EMAIL_ENABLED, req.params.id, req.azienda_id]
            );

            if (emailCambiata && !emailClean.endsWith('.local')) {
                emailAttempted = true;
                const azRes = await pool.query("SELECT nome_locale FROM aziende WHERE id = $1", [req.azienda_id]);
                const mailRes = await inviaEmailInvitoAttivazione(req, {
                    utenteId: Number(req.params.id),
                    nome: curRes.rows[0].nome,
                    email: emailClean,
                    nomeLocale: azRes.rows[0]?.nome_locale,
                    hasInitialPassword: true
                });
                emailSent = Boolean(mailRes.sent);
                emailError = mailRes.error || null;
            }
        } else {
            await pool.query("UPDATE utenti SET reparto = $1 WHERE id = $2 AND azienda_id = $3", [repartoFinale, req.params.id, req.azienda_id]);
        }

        res.json({ success: true, reparto: repartoFinale, emailAttempted, emailSent, emailError });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/utenti/:id', requireManager, async (req, res) => {
    const client = await pool.connect();
    try {
        const targetId = parseInt(req.params.id, 10);
        if (!Number.isInteger(targetId)) return res.status(400).json({ success: false, message: "ID utente non valido." });

        await client.query('BEGIN');
        await client.query("DELETE FROM email_tokens WHERE utente_id = $1", [targetId]);
        await client.query("DELETE FROM push_subscriptions WHERE utente_id = $1 AND azienda_id = $2", [targetId, req.azienda_id]);
        await client.query(
            "UPDATE messaggi_chat SET utente_id = NULL, nome_mittente = 'Ex collaboratore' WHERE utente_id = $1 AND azienda_id = $2",
            [targetId, req.azienda_id]
        );
        await client.query(
            "DELETE FROM turni WHERE utente_id = $1 AND azienda_id = $2 AND stato IN ('indisponibile', 'proposta')",
            [targetId, req.azienda_id]
        );
        await client.query("UPDATE turni SET sostituto_id = NULL WHERE sostituto_id = $1 AND azienda_id = $2", [targetId, req.azienda_id]);
        await client.query("UPDATE turni SET utente_id = NULL WHERE utente_id = $1 AND azienda_id = $2", [targetId, req.azienda_id]);
        await client.query("DELETE FROM utenti WHERE id = $1 AND azienda_id = $2", [targetId, req.azienda_id]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (err) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: err.message });
    } finally {
        client.release();
    }
});

// --- API VEICOLI ---
app.get('/api/veicoli', async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM veicoli WHERE azienda_id = $1 ORDER BY id ASC", [req.azienda_id]);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/veicoli', requireManager, async (req, res) => {
    try {
        await pool.query("INSERT INTO veicoli (nome, tipo, azienda_id) VALUES ($1, $2, $3)", [(req.body.nome || '').trim(), req.body.tipo, req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/veicoli/:id', requireManager, async (req, res) => {
    try {
        await pool.query("DELETE FROM veicoli WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

const MOTIVI_ASSENZA_CONSENTITI = [
    'Ferie / Permesso',
    'Indisponibilità personale',
    'Riposo richiesto',
    'Altro motivo non sanitario'
];

// --- API TURNI & SCAMBI ---
app.get('/api/turni', async (req, res) => {
    try {
        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        const query = isManagerOrSA
            ? `
                SELECT t.*, u.nome as nome_proprietario, v.nome as nome_veicolo, s.nome as nome_sostituto
                FROM turni t
                LEFT JOIN utenti u ON t.utente_id = u.id
                LEFT JOIN veicoli v ON t.veicolo_id = v.id
                LEFT JOIN utenti s ON t.sostituto_id = s.id
                WHERE t.azienda_id = $1
                ORDER BY t.giorno ASC, t.orario ASC
            `
            : `
                SELECT t.*, u.nome as nome_proprietario, v.nome as nome_veicolo, s.nome as nome_sostituto
                FROM turni t
                LEFT JOIN utenti u ON t.utente_id = u.id
                LEFT JOIN veicoli v ON t.veicolo_id = v.id
                LEFT JOIN utenti s ON t.sostituto_id = s.id
                WHERE t.azienda_id = $1
                  AND (t.stato <> 'indisponibile' OR t.utente_id = $2)
                ORDER BY t.giorno ASC, t.orario ASC
            `;
        const params = isManagerOrSA ? [req.azienda_id] : [req.azienda_id, req.user.id];
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/turni', async (req, res) => {
    try {
        let { giorno, orario, utente_id, reparto, veicolo_id, ricorrenza, stato, forza_riposo } = req.body;
        if (req.user.ruolo === 'staff') {
            if (Number(utente_id) !== Number(req.user.id)) return res.status(403).json({ success: false, message: "Puoi inserire richieste solo per il tuo profilo." });
            if (!['proposta', 'indisponibile'].includes(stato)) return res.status(403).json({ success: false, message: "Operazione non consentita." });
            veicolo_id = null;
        }

        if (stato === 'indisponibile') {
            const motivoPulito = String(orario || '').trim();
            orario = MOTIVI_ASSENZA_CONSENTITI.includes(motivoPulito) ? motivoPulito : 'Indisponibilità personale';
        }

        const numSettimane = Math.min(Math.max(parseInt(ricorrenza, 10) || 1, 1), 12);
        const idVeicoloSafe = veicolo_id ? parseInt(veicolo_id, 10) : null;

        const uRes = await pool.query("SELECT nome, reparto FROM utenti WHERE id = $1 AND azienda_id = $2", [utente_id, req.azienda_id]);
        if (uRes.rows.length === 0) return res.status(404).json({ success: false, message: "Utente non trovato." });

        const nomeDip = uRes.rows[0].nome;
        let repartoFinale = (reparto || '').trim();
        if (!repartoFinale && stato !== 'indisponibile') {
            repartoFinale = parseCompitiList(uRes.rows[0].reparto)[0] || null;
        }

        const candidati = [];
        for (let i = 0; i < numSettimane; i++) {
            candidati.push({ giorno: spostaGiornoStr(giorno, i * 7), orario, utente_id, reparto: repartoFinale, veicolo_id: idVeicoloSafe });
        }

        if (stato !== 'indisponibile') {
            const check = await verificaConflittiTurni(req.azienda_id, candidati);
            if (check.bloccato) return res.json({ success: false, message: check.message });
            if (check.warnings.length > 0 && !forza_riposo) return res.json({ success: false, richiedeConfermaRiposo: true, warnings: check.warnings });
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const cand of candidati) {
                await client.query(
                    "INSERT INTO turni (giorno, orario, utente_id, reparto, veicolo_id, stato, azienda_id) VALUES ($1, $2, $3, $4, $5, $6, $7)",
                    [cand.giorno, cand.orario, cand.utente_id, cand.reparto, cand.veicolo_id, stato, req.azienda_id]
                );
            }
            await client.query('COMMIT');
        } catch (dbErr) {
            await client.query('ROLLBACK');
            throw dbErr;
        } finally {
            client.release();
        }

        if (stato === 'confermato') {
            const msg = numSettimane > 1
                ? `Ti sono stati assegnati ${numSettimane} turni dal ${giorno} (${orario})${repartoFinale ? ` • ${repartoFinale}` : ''}.`
                : `Nuovo turno il ${giorno} (${orario})${repartoFinale ? ` • ${repartoFinale}` : ''}.`;
            await inviaNotificaUtenti([utente_id], req.azienda_id, '📅 Nuovo Turno Assegnato', msg, 'nuovo-turno');
        } else if (stato === 'proposta') {
            await notificaManagerAzienda(req.azienda_id, '✋ Nuova Proposta Turno', `${nomeDip} ha proposto disponibilità per il ${giorno} (${orario}).`, 'proposta-turno');
        } else if (stato === 'indisponibile') {
            await notificaManagerAzienda(req.azienda_id, '🚫 Assenza Segnalata', `${nomeDip} ha segnalato assenza il ${giorno} (${orario}).`, 'assenza-turno');
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.delete('/api/turni/:id', async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT * FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        const t = turnoRes.rows[0];
        if (!t) return res.status(404).json({ success: false, message: "Turno non trovato." });

        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        const isProprietario = Number(t.utente_id) === Number(req.user.id);
        if (!isManagerOrSA && !(isProprietario && ['proposta', 'indisponibile'].includes(t.stato))) {
            return res.status(403).json({ success: false, message: "Non hai i permessi per eliminare questo turno." });
        }

        await pool.query("DELETE FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (t.utente_id && t.stato !== 'indisponibile') {
            const title = t.stato === 'proposta' ? '❌ Proposta Turno Rimossa' : '🗑️ Turno Annullato';
            const body = `Il turno del ${t.giorno} (${t.orario}) è stato rimosso dalla bacheca.`;
            await inviaNotificaUtenti([t.utente_id], req.azienda_id, title, body, 'turno-eliminato');
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/orario', requireManager, async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT * FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (turnoRes.rows.length === 0) return res.status(404).json({ success: false, message: "Turno non trovato." });
        const t = turnoRes.rows[0];

        const check = await verificaConflittiTurni(req.azienda_id, [{ giorno: t.giorno, orario: req.body.orario, utente_id: t.utente_id, reparto: t.reparto, veicolo_id: t.veicolo_id }], req.params.id);
        if (check.bloccato) return res.json({ success: false, message: check.message });
        if (check.warnings.length > 0 && !req.body.forza_riposo) return res.json({ success: false, richiedeConfermaRiposo: true, warnings: check.warnings });

        await pool.query("UPDATE turni SET orario = $1 WHERE id = $2 AND azienda_id = $3", [req.body.orario, req.params.id, req.azienda_id]);
        await inviaNotificaUtenti([t.utente_id], req.azienda_id, '✏️ Orario Turno Modificato', `Il tuo turno del ${t.giorno} ha un nuovo orario: ${req.body.orario}.`, 'turno-modificato');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/conferma', requireManager, async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT * FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (turnoRes.rows.length === 0) return res.status(404).json({ success: false, message: "Turno non trovato." });
        const t = turnoRes.rows[0];

        const check = await verificaConflittiTurni(req.azienda_id, [{ giorno: t.giorno, orario: t.orario, utente_id: t.utente_id, reparto: t.reparto, veicolo_id: t.veicolo_id }], req.params.id);
        if (check.bloccato) return res.json({ success: false, message: check.message });
        if (check.warnings.length > 0 && !(req.body && req.body.forza_riposo)) return res.json({ success: false, richiedeConfermaRiposo: true, warnings: check.warnings });

        await pool.query("UPDATE turni SET stato = 'confermato' WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        await inviaNotificaUtenti([t.utente_id], req.azienda_id, '✅ Turno Confermato', `La tua proposta per il ${t.giorno} (${t.orario}) è stata confermata!`, 'turno-confermato');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/richiedi-scambio', async (req, res) => {
    try {
        const turnoRes = await pool.query(
            `SELECT t.*, u.nome AS nome_proprietario FROM turni t LEFT JOIN utenti u ON t.utente_id = u.id
             WHERE t.id = $1 AND t.azienda_id = $2 AND t.stato = 'confermato'`,
            [req.params.id, req.azienda_id]
        );
        if (turnoRes.rows.length === 0) return res.json({ success: false, message: "Turno non disponibile per lo scambio." });
        const t = turnoRes.rows[0];

        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        if (!isManagerOrSA && Number(t.utente_id) !== Number(req.user.id)) return res.status(403).json({ success: false, message: "Non autorizzato." });

        await pool.query("UPDATE turni SET stato = 'scambio', sostituto_id = NULL WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        await notificaColleghiReparto(req.azienda_id, t.reparto, t.utente_id, '🔄 Richiesta Scambio Turno', `${t.nome_proprietario || 'Un collega'} cerca sostituzione il ${t.giorno} (${t.orario}).`, 'scambio-aperto');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/annulla-scambio', async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT utente_id FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (turnoRes.rows.length === 0) return res.status(404).json({ success: false, message: "Turno non trovato." });
        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        if (!isManagerOrSA && Number(turnoRes.rows[0].utente_id) !== Number(req.user.id)) return res.status(403).json({ success: false, message: "Non autorizzato." });

        await pool.query("UPDATE turni SET stato = 'confermato', sostituto_id = NULL WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/accetta-scambio', async (req, res) => {
    try {
        const sostitutoId = Number(req.user.id);
        const turnoRes = await pool.query(
            `SELECT t.*, u.nome AS nome_proprietario FROM turni t LEFT JOIN utenti u ON t.utente_id = u.id
             WHERE t.id = $1 AND t.azienda_id = $2`,
            [req.params.id, req.azienda_id]
        );
        if (turnoRes.rows.length === 0) return res.status(404).json({ success: false, message: "Turno non trovato." });
        const turno = turnoRes.rows[0];
        if (turno.stato !== 'scambio' || Number(turno.utente_id) === sostitutoId) return res.json({ success: false, message: "Scambio non disponibile." });

        const compitiCandidato = parseCompitiList(req.user.reparto).map(c => c.toLowerCase());
        const repartoTurno = (turno.reparto || '').trim().toLowerCase();
        if (!repartoTurno || !compitiCandidato.includes(repartoTurno)) {
            return res.status(403).json({ success: false, message: `Puoi accettare solo scambi del reparto ${turno.reparto || '-'}.` });
        }

        const check = await verificaConflittiTurni(req.azienda_id, [{ giorno: turno.giorno, orario: turno.orario, utente_id: sostitutoId, reparto: turno.reparto, veicolo_id: null }], req.params.id);
        if (check.bloccato) return res.json({ success: false, message: check.message });

        await pool.query("UPDATE turni SET stato = 'scambio_proposto', sostituto_id = $1 WHERE id = $2 AND azienda_id = $3", [sostitutoId, req.params.id, req.azienda_id]);
        await notificaManagerAzienda(req.azienda_id, '🤝 Scambio da Approvare', `${req.user.nome} si è proposto al posto di ${turno.nome_proprietario || 'un collega'} il ${turno.giorno} (${turno.orario}).`, 'scambio-proposto');
        await inviaNotificaUtenti([turno.utente_id], req.azienda_id, '🤝 Sostituto Trovato', `${req.user.nome} ha accettato il tuo turno del ${turno.giorno} (${turno.orario}).`, 'scambio-proposto');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/ritira-scambio', async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT sostituto_id FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (turnoRes.rows.length === 0) return res.status(404).json({ success: false, message: "Turno non trovato." });
        const isManagerOrSA = req.user.ruolo === 'manager' || req.user.isSuperAdmin;
        if (!isManagerOrSA && Number(turnoRes.rows[0].sostituto_id) !== Number(req.user.id)) return res.status(403).json({ success: false, message: "Non autorizzato." });

        await pool.query("UPDATE turni SET stato = 'scambio', sostituto_id = NULL WHERE id = $1 AND azienda_id = $2 AND stato = 'scambio_proposto'", [req.params.id, req.azienda_id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/approva-scambio', requireManager, async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT * FROM turni WHERE id = $1 AND azienda_id = $2 AND stato = 'scambio_proposto'", [req.params.id, req.azienda_id]);
        if (turnoRes.rows.length === 0 || !turnoRes.rows[0].sostituto_id) return res.json({ success: false, message: "Nessun sostituto da approvare." });
        const t = turnoRes.rows[0];

        const check = await verificaConflittiTurni(req.azienda_id, [{ giorno: t.giorno, orario: t.orario, utente_id: t.sostituto_id, reparto: t.reparto, veicolo_id: t.veicolo_id }], req.params.id);
        if (check.bloccato) return res.json({ success: false, message: check.message });
        if (check.warnings.length > 0 && !(req.body && req.body.forza_riposo)) return res.json({ success: false, richiedeConfermaRiposo: true, warnings: check.warnings });

        await pool.query("UPDATE turni SET utente_id = sostituto_id, sostituto_id = NULL, stato = 'confermato' WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        await inviaNotificaUtenti([t.utente_id], req.azienda_id, '✅ Scambio Approvato', `Lo scambio del ${t.giorno} (${t.orario}) è stato confermato.`, 'scambio-approvato');
        await inviaNotificaUtenti([t.sostituto_id], req.azienda_id, '✅ Nuovo Turno da Scambio', `Scambio approvato! Il turno del ${t.giorno} (${t.orario}) è ora tuo.`, 'scambio-approvato');
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/turni/:id/rifiuta-scambio', requireManager, async (req, res) => {
    try {
        const turnoRes = await pool.query("SELECT * FROM turni WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        const t = turnoRes.rows[0];
        await pool.query("UPDATE turni SET stato = 'confermato', sostituto_id = NULL WHERE id = $1 AND azienda_id = $2", [req.params.id, req.azienda_id]);
        if (t) {
            await inviaNotificaUtenti([t.utente_id], req.azienda_id, '❌ Scambio Rifiutato', `Lo scambio del ${t.giorno} (${t.orario}) non è stato approvato.`, 'scambio-rifiutato');
            if (t.sostituto_id) await inviaNotificaUtenti([t.sostituto_id], req.azienda_id, '❌ Scambio Rifiutato', `La sostituzione del ${t.giorno} (${t.orario}) non è stata approvata.`, 'scambio-rifiutato');
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// --- STATISTICHE MENSILI ---
app.get('/api/statistiche/mensili', requireManager, async (req, res) => {
    try {
        const mese = req.query.mese;
        if (!mese) return res.json({ mese: '', riepilogo: [], dettaglio_turni: [] });

        const impRes = await pool.query("SELECT ccnl, santo_patrono FROM impostazioni WHERE azienda_id = $1 LIMIT 1", [req.azienda_id]);
        const ccnlConfig = getCcnlConfig(impRes.rows[0]?.ccnl);
        const santoPatrono = normalizzaSantoPatrono(impRes.rows[0]?.santo_patrono);

        const query = `
            SELECT u.id, u.nome, u.reparto, t.id AS turno_id, t.giorno, t.orario, t.reparto AS reparto_turno, v.nome AS nome_veicolo
            FROM utenti u
            LEFT JOIN turni t ON u.id = t.utente_id
                AND t.giorno LIKE $1
                AND t.stato IN ('confermato', 'assegnato', 'scambio', 'scambio_proposto')
                AND t.azienda_id = $2
            LEFT JOIN veicoli v ON t.veicolo_id = v.id
            WHERE u.ruolo != 'manager' AND u.azienda_id = $2
            ORDER BY u.id ASC, t.giorno ASC, t.orario ASC
        `;
        const result = await pool.query(query, [`${mese}-%`, req.azienda_id]);

        const statistiche = {};
        const dettaglioTurni = [];
        const round2 = (n) => Math.round(n * 100) / 100;

        result.rows.forEach(row => {
            if (!statistiche[row.id]) {
                statistiche[row.id] = { id: row.id, nome: row.nome, reparto: row.reparto, totale_turni: 0, ore_ordinarie: 0, ore_notturne: 0, ore_domenicali: 0, ore_festive: 0, ore_notturne_festive: 0, totale_ore: 0 };
            }
            if (row.orario && row.giorno) {
                const dett = calcolaDettaglioOreTurno(row.giorno, row.orario, ccnlConfig, santoPatrono);
                statistiche[row.id].totale_turni += 1;
                statistiche[row.id].ore_ordinarie = round2(statistiche[row.id].ore_ordinarie + dett.ore_ordinarie);
                statistiche[row.id].ore_notturne = round2(statistiche[row.id].ore_notturne + dett.ore_notturne);
                statistiche[row.id].ore_domenicali = round2(statistiche[row.id].ore_domenicali + dett.ore_domenicali);
                statistiche[row.id].ore_festive = round2(statistiche[row.id].ore_festive + dett.ore_festive);
                statistiche[row.id].ore_notturne_festive = round2(statistiche[row.id].ore_notturne_festive + dett.ore_notturne_festive);
                statistiche[row.id].totale_ore = round2(statistiche[row.id].totale_ore + dett.totale_ore);

                dettaglioTurni.push({
                    giorno: row.giorno, dipendente: row.nome, reparto: row.reparto_turno || row.reparto || '-',
                    orario: row.orario, mezzo: row.nome_veicolo || '-', ...dett
                });
            }
        });

        dettaglioTurni.sort((a, b) => a.giorno.localeCompare(b.giorno) || a.dipendente.localeCompare(b.dipendente));
        const statsArray = Object.values(statistiche).sort((a, b) => b.totale_ore - a.totale_ore || b.totale_turni - a.totale_turni);

        res.json({ mese, ccnl_info: { ...ccnlConfig, santo_patrono: santoPatrono }, riepilogo: statsArray, dettaglio_turni: dettaglioTurni });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// AVVIO SERVER
async function avviaServer() {
    try {
        await pool.query("SELECT NOW()");
        console.log("🚀 Connesso a PostgreSQL!");
        await creaTabelle();
        avviaSchedulerPuliziaMensileChat();
    } catch (err) {
        console.error("Errore connessione/setup PostgreSQL:", err);
    }

    const server = app.listen(PORT, () => console.log(`Server avviato sulla porta ${PORT}`));
    process.on('SIGTERM', () => {
        if (chatCleanupInterval) clearInterval(chatCleanupInterval);
        server.close(() => pool.end().catch(() => {}));
    });
}

avviaServer();
