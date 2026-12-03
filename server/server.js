const express = require('express');
const { Sequelize, DataTypes, Op } = require('sequelize');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
require('dotenv').config();
const { OAuth2Client } = require('google-auth-library');
const nodemailer = require('nodemailer');
const geoip = require('geoip-lite');   // offline MaxMind-lite lookup — no outbound network call
const compression = require('compression');
const auth = require('./lib/auth');
const campus = require('./lib/campus');
const realtime = require('./lib/realtime');

const app = express();
// nginx runs on the same box in front of this process — without this,
// req.ip is always nginx's own loopback address, not the real client IP,
// which would make IP-based security logging and geo-lookup meaningless.
app.set('trust proxy', 'loopback');
app.use(express.json());
app.use(cors());
// Every JSON response (message lists especially) and the web bundle's own
// JS/CSS go out gzipped — smaller, faster responses matter a lot more once
// there are hundreds of concurrent clients than with a handful.
app.use(compression());

// UTILS
function normalizePhone(phone) {
    if (!phone) return '';
    return phone.replace(/[^\d]/g, '').slice(-10);
}

// TRAFFIC LOGGER
app.use((req, res, next) => {
    console.log(`[${new Date().toLocaleTimeString()}] ${req.method} ${req.url}`);
    next();
});

// STATIC FOLDERS
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

// Reads one cookie value without pulling in a cookie-parser dependency — all
// we need is this one name.
function readCookie(req, name) {
    const header = req.headers.cookie;
    if (!header) return null;
    const pair = header.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
    return pair ? decodeURIComponent(pair.slice(name.length + 1)) : null;
}

// Issues a session the same way at every sign-in path (Google, OTP, 2FA) —
// the JSON body for the mobile app's Authorization-header flow, plus an
// httpOnly cookie so the web app's plain <img src="/uploads/..."> tags are
// authenticated without every component having to append a token manually.
function sendSession(req, res, user) {
    const session = auth.issueSession(user);
    res.cookie('orbit_session', session, {
        httpOnly: true,
        secure: req.secure,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: '/',
    });
    res.json({ success: true, session, user });
}

// Previously plain express.static — anyone with an uploaded file's URL could
// view it with no session at all, logged in or not, since the filename
// (timestamp + random suffix) was the only thing standing between a stranger
// and someone's photo. A plain <img src> / RN <Image> can't send an
// Authorization header, so this accepts the session three ways: the bearer
// header (used by nothing in-app today, but kept for parity with every other
// route), the orbit_session cookie the web app now gets at sign-in, or a
// ?token= query param the mobile app appends itself (see resolveMediaUrl).
app.use('/uploads', (req, res, next) => {
    const bearer = (req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    const cookie = readCookie(req, 'orbit_session');
    const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
    const token = bearer || cookie || queryToken;
    if (!token) return res.status(401).end();
    try {
        auth.verifySession(token);
    } catch (e) {
        // A query-string token (mobile's resolveMediaUrl) is a short-lived,
        // uploads-only media token, not a real session — see issueMediaToken.
        // Falls through to here rather than being tried first since the
        // bearer/cookie paths are always real sessions.
        if (queryToken && token === queryToken) {
            try {
                auth.verifyMediaToken(queryToken);
                return next();
            } catch (e2) { /* neither token type is valid */ }
        }
        return res.status(401).end();
    }
    next();
}, express.static(uploadDir));

// Mints the short-lived, uploads-only token above for a signed-in user —
// called by the mobile app so attachment links it shares/forwards carry a
// credential that expires in hours and is useless against any other route,
// instead of the viewer's real 7-day session token.
app.post('/api/media/token', auth.requireAuth, (req, res) => {
    res.json({ token: auth.issueMediaToken(req.user), expires_in: 7200 });
});

// CampusOne embeds the messenger in an iframe at /connect, so it must be
// allowed to frame us — while everyone else is still refused. 'self' keeps the
// standalone site working.
const CAMPUS_URL = process.env.CAMPUS_URL || 'https://campusone.cutm.ac.in';
app.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${CAMPUS_URL}`);
    // X-Frame-Options has no origin-list equivalent and would override the CSP
    // in older browsers, so it is deliberately not set.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
});

// Where an unauthenticated visitor is sent to sign in. Exposed to the client so
// the redirect target is configured in one place.
// Sign-in: Google (ID-token verification, no client secret needed for this
// flow — a code-exchange flow would need GOOGLE_CLIENT_SECRET, verifying a
// token Google already signed does not) and passwordless email OTP.
const GOOGLE_WEB_CLIENT_ID = process.env.GOOGLE_WEB_CLIENT_ID;
const GOOGLE_ANDROID_CLIENT_ID = process.env.GOOGLE_ANDROID_CLIENT_ID;
const googleClient = new OAuth2Client();

const mailer = process.env.SMTP_HOST
    ? nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: false, // STARTTLS on 587, not implicit TLS
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
        // Without pooling, every send opens a fresh TCP+TLS+auth handshake to
        // Gmail — a few seconds by itself. Pooling keeps connections warm so
        // only the very first send after a cold start pays that cost.
        pool: true,
        maxConnections: 3,
        maxMessages: 100,
    })
    : null;

app.get('/api/config', (req, res) => {
    res.json({ google_web_client_id: GOOGLE_WEB_CLIENT_ID || null });
});

// Serve the Web App assets (css/js). index:false so express.static does not
// auto-serve public/index.html at '/', which would shadow the landing page route below.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// FILE UPLOAD SETUP
//
// file.originalname comes from the multipart Content-Disposition header,
// which some clients can't control — notably expo-file-system's
// File.upload() (mobile's uploader), which has no filename option and
// always advertises the picked file's local cache-path basename instead
// (often a UUID-looking temp name for content:// picks). The mobile
// client knows the real name and passes it as ?name=, which — when
// present — wins over whatever the multipart header says.
const desiredUploadName = (req) => {
    const raw = req.query?.name;
    if (!raw || typeof raw !== 'string') return null;
    // Strip path separators and control chars — this only ever becomes a
    // disk filename fragment, never a path.
    const cleaned = raw.replace(/[/\\]/g, '_').replace(/[\x00-\x1f]/g, '').trim();
    return cleaned ? cleaned.slice(0, 200) : null;
};
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => cb(null, Date.now() + '-' + (desiredUploadName(req) || file.originalname))
});
const upload = multer({ storage: storage });

// MYSQL CONNECTION
const dbConfig = {
    name: process.env.DB_NAME || 'cu_orbit',
    user: process.env.DB_USER || 'root',
    pass: process.env.DB_PASS || '@123456Valli',
    host: process.env.DB_HOST || 'localhost',
    port: 3306
};

const sequelize = new Sequelize(dbConfig.name, dbConfig.user, dbConfig.pass, {
    host: dbConfig.host,
    port: dbConfig.port,
    dialect: 'mysql',
    logging: false,
    dialectOptions: { connectTimeout: 10000 },
    // Was max: 10 — fine for a handful of people, but at real concurrent
    // load (hundreds/thousands of users, each polling and hitting the API)
    // every request needing a DB connection queues up behind only 10 of
    // them, and that queueing IS what "the app hangs" looks like from the
    // outside — not a crash, just everything waiting on `acquire` up to
    // its 30s timeout. MySQL's own default max_connections is 151; this
    // leaves headroom for a second process, migrations, and a DB client.
    pool: { max: 50, min: 2, acquire: 30000, idle: 10000 }
});

// MODELS

const User = sequelize.define('User', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    // Link to CampusOne, which is the authority for identity. Nullable so an
    // account can exist before it is claimed via SSO; unique so it can never
    // point at two Orbit users.
    campus_email: { type: DataTypes.STRING, unique: true, allowNull: true },
    // Mirrors CampusOne's role set: roleFor() yields student/faculty/admin, and
    // org_roles can elevate to examcell or coordinator. Keep these in step with
    // lib/auth-options.ts there, or elevated users get silently downgraded.
    role: { type: DataTypes.ENUM('student', 'faculty', 'admin', 'examcell', 'coordinator'), defaultValue: 'student' },
    // Only meaningful when role === 'admin' — see isSuperAdmin(). Grants
    // the one extra power an app admin doesn't have: managing who else is
    // an admin or superadmin.
    is_superadmin: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Carried from the handoff token — drives auto-provisioning of cohort and
    // campus channels without CU Orbit querying the roster on every login.
    cohort: { type: DataTypes.STRING, allowNull: true },
    campus: { type: DataTypes.STRING, allowNull: true },
    // Phone is no longer an identity key — retained as contact detail and as the
    // join key for matching legacy rows against roster.mobile.
    phone: { type: DataTypes.STRING, unique: true, allowNull: true },
    name: DataTypes.STRING,
    handle: { type: DataTypes.STRING, unique: true },
    email: DataTypes.STRING,
    avatarUrl: { type: DataTypes.STRING, defaultValue: '' },
    bio: { type: DataTypes.TEXT, defaultValue: "Hey there! I am using Let's Connect." },
    status_emoji: { type: DataTypes.STRING, defaultValue: '✨' },
    status_text: { type: DataTypes.STRING, defaultValue: '' },
    // Slack-style auto-clearing status ("in a meeting" for 1h) — null means
    // the status never expires on its own. Cleared by clearExpiredStatuses().
    status_expires_at: { type: DataTypes.DATE, allowNull: true },
    // Opt-out (not opt-in) — matches Slack's own default for digest email.
    email_digest_opt_out: { type: DataTypes.BOOLEAN, defaultValue: false },
    last_digest_sent_at: { type: DataTypes.DATE, allowNull: true },
    // Gates the one-time welcome flow shown after a user's first sign-in.
    has_onboarded: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Gates a second email-code step on the Google sign-in path specifically
    // (see POST /api/auth/google) — the email-OTP sign-in path already IS a
    // form of email-verified auth, so a second code there would be
    // redundant; this hardens the single-factor Google path instead.
    twofa_enabled: { type: DataTypes.BOOLEAN, defaultValue: false },
    presence: { type: DataTypes.ENUM('online', 'away', 'dnd', 'offline'), defaultValue: 'online' },
    // Drives "last seen" — refreshed on API activity, not on login, so it
    // reflects actual use.
    last_seen_at: { type: DataTypes.DATE, allowNull: true },
    // Superadmin-only account suspension ("Deactivate/reactivate members").
    // A deactivated user's session is rejected on every request (see auth
    // middleware), but their row and message history are kept intact.
    is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
    // Set when this row represents an installed app's bot identity rather
    // than a person — see the Apps platform models below. Reusing User (not
    // a parallel "Bot" table) means a bot shows up in member lists, is
    // @-mentionable, and posts messages through the exact same paths a
    // person's messages do, for free.
    is_bot: { type: DataTypes.BOOLEAN, defaultValue: false },
    app_id: { type: DataTypes.UUID, allowNull: true },
    // Expo push token for this device — overwritten on every sign-in/app
    // launch (see PUT /api/users/me/push-token), so it's always the most
    // recent device, not a history of every device ever signed in.
    push_token: { type: DataTypes.STRING, allowNull: true },
    // Global "pause all notifications until this time" — separate from the
    // churny online/away/offline presence field (which gets overwritten on
    // basically every request via touchLastSeen/socket connect), so a DND
    // window can't be silently clobbered by the next API call.
    dnd_until: { type: DataTypes.DATE, allowNull: true },
    // Opt-in, "MM-DD" only (no year) — Birthday Bot's source of truth. Null
    // means this user has never set one and is simply skipped every day.
    birthday: { type: DataTypes.STRING, allowNull: true },
});

const Workspace = sequelize.define('Workspace', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    name: { type: DataTypes.STRING, allowNull: false },
    slug: { type: DataTypes.STRING, unique: true },
    icon_url: { type: DataTypes.STRING, defaultValue: '' },
    description: { type: DataTypes.TEXT, defaultValue: '' },
    member_count: { type: DataTypes.INTEGER, defaultValue: 0 },
    // Slack-style permission: off (default) lets any member create a
    // (public) channel; on restricts channel creation to workspace admins.
    // Private-channel creation has its own separate admin-only rule either
    // way (see POST /api/workspaces/:workspaceId/channels).
    restrict_channel_creation: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Birthday Bot's one designated celebrations channel — like Slack's
    // BirthdayBot, there's a single admin-chosen channel, not a per-channel
    // setting, since birthdays aren't tied to any one conversation.
    birthday_channel_id: { type: DataTypes.UUID, allowNull: true },
    // "YYYY-MM-DD" of the last day the birthday sweep actually ran — guards
    // against double-posting if the server restarts within the same minute
    // window the sweep fires in.
    last_birthday_run_date: { type: DataTypes.STRING, allowNull: true },
});

const Channel = sequelize.define('Channel', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    workspace_id: { type: DataTypes.UUID, allowNull: true },
    name: { type: DataTypes.STRING, allowNull: false },
    type: { type: DataTypes.ENUM('public', 'private'), defaultValue: 'public' },
    topic: { type: DataTypes.STRING, defaultValue: '' },
    avatar_url: { type: DataTypes.STRING, allowNull: true },
    member_count: { type: DataTypes.INTEGER, defaultValue: 0 },
    pinned_message_count: { type: DataTypes.INTEGER, defaultValue: 0 },
    is_muted: { type: DataTypes.BOOLEAN, defaultValue: false },
    invite_code: { type: DataTypes.STRING, unique: true },
    created_by: { type: DataTypes.STRING, allowNull: true },
    restricted_messaging: { type: DataTypes.BOOLEAN, defaultValue: false },
    info_edit_restricted: { type: DataTypes.BOOLEAN, defaultValue: false },
    approval_required: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Superadmin "deactivate" instead of delete — the channel and its history
    // stay intact, just hidden and read/write-locked, until reactivated.
    is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
    // Channel-admin-level "archive" (distinct from superadmin deactivate
    // above): read-only, everyone can still see it and scroll history, just
    // can't post — and it stays visible/browsable rather than disappearing.
    // A channel's own admin can do this to their own channel; deactivate
    // stays a workspace-admin-only moderation action.
    archived_at: { type: DataTypes.DATE, allowNull: true },
});

const ChannelMember = sequelize.define('ChannelMember', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    channelId: { type: DataTypes.UUID, allowNull: false },
    userId: { type: DataTypes.STRING, allowNull: false },
    role: { type: DataTypes.ENUM('admin', 'member'), defaultValue: 'member' }
}, {
    indexes: [
        { fields: ['userId'] },
        { fields: ['channelId'] },
    ],
});

// A student's invite-link join is held here for a channel admin to act on,
// instead of being silently dropped (see POST /api/channels/join-by-link).
const ChannelJoinRequest = sequelize.define('ChannelJoinRequest', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channelId: { type: DataTypes.UUID, allowNull: false },
    userId: { type: DataTypes.STRING, allowNull: false },
    userName: { type: DataTypes.STRING },
    status: { type: DataTypes.ENUM('pending', 'approved', 'rejected'), defaultValue: 'pending' },
});

const ConversationPref = sequelize.define('ConversationPref', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    userId: { type: DataTypes.STRING, allowNull: false },
    containerId: { type: DataTypes.STRING, allowNull: false },
    isPinned: { type: DataTypes.BOOLEAN, defaultValue: false },
    isMuted: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Null = muted until manually unmuted. Set = auto-expiring "mute for 1h"
    // style mute; isMuted stays true the whole time so existing readers of
    // isMuted alone still work, this just adds an expiry on top.
    mutedUntil: { type: DataTypes.DATE, allowNull: true },
    isHidden: { type: DataTypes.BOOLEAN, defaultValue: false },
    // A preset key ('ocean', 'sunset', ...) or null for the default
    // background — per-user, per-conversation, same as pin/mute.
    wallpaper: { type: DataTypes.STRING, allowNull: true },
    // Free-text sidebar folder name ("Clubs", "Classes", ...) or null for
    // the default, unsectioned group — per-user, per-conversation, same
    // shape as wallpaper. Not a separate Sections table: a section only
    // exists as the set of conversations currently carrying its name,
    // same "no table when a scalar column already covers it" call this
    // session already made for wallpaper/2FA/report audit entries.
    section: { type: DataTypes.STRING, allowNull: true }
}, {
    // findOne({ userId, containerId }) runs once per channel/DM on every
    // home-feed load — unindexed, that's a full table scan per row.
    indexes: [{ fields: ['userId', 'containerId'] }],
});

const Message = sequelize.define('Message', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channelId: { type: DataTypes.STRING, allowNull: true },
    dm_id: { type: DataTypes.STRING, allowNull: true },
    senderId: { type: DataTypes.STRING, allowNull: false },
    senderName: { type: DataTypes.STRING },
    senderAvatarUrl: { type: DataTypes.STRING },
    body: { type: DataTypes.TEXT },
    type: { type: DataTypes.ENUM('text', 'image', 'video', 'voice', 'file', 'system', 'poll', 'event'), defaultValue: 'text' },
    attachments: { type: DataTypes.JSON, defaultValue: [] },
    reactions: { type: DataTypes.JSON, defaultValue: [] },
    thread_reply_count: { type: DataTypes.INTEGER, defaultValue: 0 },
    is_pinned: { type: DataTypes.BOOLEAN, defaultValue: false },
    status: { type: DataTypes.STRING, defaultValue: 'sent' },
    timestamp: { type: DataTypes.BIGINT, defaultValue: () => Date.now() },
    edited_at: { type: DataTypes.DATE, allowNull: true },
    // "View message edit history" (superadmin) — every prior body, oldest
    // first, pushed here right before each overwrite.
    edit_history: { type: DataTypes.JSON, defaultValue: [] },
    // "View deleted messages" (superadmin) — messages are soft-deleted so
    // this stays possible; every other read path filters deleted_at IS NULL.
    deleted_at: { type: DataTypes.DATE, allowNull: true },
    // Snapshotted at send time ({id, sender_name, text}), not a live FK — a
    // quoted reply should still render even if the original is later edited
    // or soft-deleted.
    reply_to: { type: DataTypes.JSON, allowNull: true },
    // Real, indexed reference to the same message reply_to.id already
    // carries as a snapshot — this is what the Threads feature actually
    // queries by; reply_to stays the display-time quote preview.
    parent_message_id: { type: DataTypes.STRING, allowNull: true },
    // Forwarded messages carry the original sender's name for a "Forwarded
    // from X" label; the body/attachments are already a plain copy.
    forwarded_from: { type: DataTypes.JSON, allowNull: true },
    // Set only when type === 'poll' — the Poll row holds the question/options/votes.
    poll_id: { type: DataTypes.UUID, allowNull: true },
    // Set only when type === 'event' — mirrors poll_id's pattern; the Event
    // row holds the title/time/RSVPs.
    event_id: { type: DataTypes.UUID, allowNull: true },
}, {
    // Every hot read path filters on one of these plus an ORDER BY timestamp
    // (chat history, home feed's last-message lookup, unread counts) — without
    // these, each of those queries is a full table scan that gets slower as
    // message history grows.
    indexes: [
        { fields: ['channelId', 'timestamp'] },
        { fields: ['dm_id', 'timestamp'] },
        { fields: ['parent_message_id'] },
    ],
});

/** Per-user "last opened this thread" marker — Threads' unread state. A
 *  thread has no single global read/unread state (that's what the old,
 *  never-used Thread model got wrong: one has_unread boolean can't mean
 *  "read for you, unread for them" at the same time). */
const ThreadRead = sequelize.define('ThreadRead', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    parent_message_id: { type: DataTypes.STRING, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },
    last_read_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, {
    indexes: [{ unique: true, fields: ['parent_message_id', 'user_id'] }],
});

/**
 * "View activity logs (audit trail)" — superadmin-only record of actions
 * that affect other people's accounts, channels, or messages. Not every
 * API call, just the ones a workspace owner would actually want to review.
 */
const AuditLog = sequelize.define('AuditLog', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    actor_id: { type: DataTypes.STRING, allowNull: false },
    actor_name: { type: DataTypes.STRING },
    action: { type: DataTypes.STRING, allowNull: false },
    target_type: { type: DataTypes.STRING, allowNull: true },
    target_id: { type: DataTypes.STRING, allowNull: true },
    detail: { type: DataTypes.STRING, allowNull: true },
});

/**
 * "Security monitor / attacks & suspicious activity" — a lightweight event
 * log distinct from AuditLog: AuditLog is "what an admin did," this is
 * "what an unauthenticated or misbehaving caller tried." Best-effort only
 * (see logSecurityEvent) — a logging failure must never break the request
 * that triggered it.
 */
const SecurityEvent = sequelize.define('SecurityEvent', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    type: { type: DataTypes.STRING, allowNull: false },   // e.g. 'invalid_login', 'invalid_token', 'rate_limited'
    ip: { type: DataTypes.STRING, allowNull: true },
    location: { type: DataTypes.STRING, allowNull: true },   // "City, Country" from offline geo-IP lookup
    detail: { type: DataTypes.STRING, allowNull: true },
}, {
    indexes: [{ fields: ['createdAt'] }],
});

/** "Polls in channels" — options are a plain array of strings, indexed by position. */
const Poll = sequelize.define('Poll', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channel_id: { type: DataTypes.STRING, allowNull: false },
    question: { type: DataTypes.STRING, allowNull: false },
    options: { type: DataTypes.JSON, allowNull: false },   // string[]
    multiple_choice: { type: DataTypes.BOOLEAN, defaultValue: false },
    created_by: { type: DataTypes.STRING, allowNull: false },
    closed: { type: DataTypes.BOOLEAN, defaultValue: false },
    // Channel Quiz (WhatsApp Channels-style): a poll with one designated
    // right answer, revealed to each voter only after they answer — never
    // sent to the client beforehand, so reading the network response can't
    // spoil it. quiz_mode implies multiple_choice stays false regardless of
    // what the creator passed (a quiz has exactly one correct option).
    quiz_mode: { type: DataTypes.BOOLEAN, defaultValue: false },
    correct_option_index: { type: DataTypes.INTEGER, allowNull: true },
    option_images: { type: DataTypes.JSON, allowNull: true },   // (string|null)[], parallel to options
});

const PollVote = sequelize.define('PollVote', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    poll_id: { type: DataTypes.UUID, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },
    option_index: { type: DataTypes.INTEGER, allowNull: false },
}, {
    indexes: [{ unique: true, fields: ['poll_id', 'user_id', 'option_index'] }],
});

/**
 * "Events in channels" — Slack Events-app equivalent. One row per created
 * event, posted as a type: 'event' message the same way a Poll is posted
 * as type: 'poll'. message_id is kept so the reminder sweep's own posts
 * and the RSVP endpoint both know which bot message to re-render counts
 * into (same "update the bot's own message in place" idea button-click
 * interactions use).
 */
const Event = sequelize.define('Event', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channel_id: { type: DataTypes.STRING, allowNull: false },
    created_by: { type: DataTypes.STRING, allowNull: false },
    created_by_name: { type: DataTypes.STRING, allowNull: true },
    title: { type: DataTypes.STRING, allowNull: false },
    description: { type: DataTypes.TEXT, allowNull: true },
    event_at: { type: DataTypes.DATE, allowNull: false },
    message_id: { type: DataTypes.UUID, allowNull: true },
    reminder_24h_sent: { type: DataTypes.BOOLEAN, defaultValue: false },
    reminder_1h_sent: { type: DataTypes.BOOLEAN, defaultValue: false },
});

const EventRsvp = sequelize.define('EventRsvp', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    event_id: { type: DataTypes.UUID, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },
    response: { type: DataTypes.ENUM('yes', 'no', 'maybe'), allowNull: false },
}, {
    indexes: [{ unique: true, fields: ['event_id', 'user_id'] }],
});

/**
 * "Delete for me" — hides a message from one person's view only, unlike
 * DELETE /api/messages/:id ("delete for everyone") which soft-deletes the
 * row for the whole conversation. No permission check beyond being able to
 * read the container at all: hiding something from your own view is never
 * restricted by author/moderator rules.
 */
/** A team-uploaded reaction emoji, addressed by :shortcode: the same way
 *  Slack's custom emoji work — stored as just another uploaded file
 *  (reuses the existing /uploads pipeline), never as raw image bytes here. */
const CustomEmoji = sequelize.define('CustomEmoji', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    name: { type: DataTypes.STRING, unique: true, allowNull: false },   // stored without colons, e.g. "partyblob"
    image_url: { type: DataTypes.STRING, allowNull: false },
    created_by: { type: DataTypes.STRING, allowNull: false },
});

const HiddenMessage = sequelize.define('HiddenMessage', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    user_id: { type: DataTypes.STRING, allowNull: false },
    message_id: { type: DataTypes.UUID, allowNull: false },
}, {
    indexes: [{ unique: true, fields: ['user_id', 'message_id'] }],
});

/** "Starred messages" — a private per-user bookmark, not visible to anyone else. */
const StarredMessage = sequelize.define('StarredMessage', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    user_id: { type: DataTypes.STRING, allowNull: false },
    message_id: { type: DataTypes.UUID, allowNull: false },
    container_id: { type: DataTypes.STRING, allowNull: false },
}, {
    indexes: [{ unique: true, fields: ['user_id', 'message_id'] }],
});

/**
 * "Send later" — a message queued to actually post at a future time. A
 * lightweight setInterval sweep (see sendDueScheduledMessages below) polls
 * for due rows and hands each one to the exact same createMessage() a
 * normal send uses, so a scheduled message is indistinguishable from a
 * live one once it lands — same mentions/push/realtime handling, no
 * separate code path to keep in sync.
 */
const ScheduledMessage = sequelize.define('ScheduledMessage', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    sender_id: { type: DataTypes.STRING, allowNull: false },
    sender_name: { type: DataTypes.STRING },
    sender_avatar_url: { type: DataTypes.STRING },
    channel_id: { type: DataTypes.STRING, allowNull: false },   // a channel id or a DM's "a_b" id, same as Message
    body: { type: DataTypes.TEXT },
    type: { type: DataTypes.STRING, defaultValue: 'text' },
    media_url: { type: DataTypes.STRING },
    media_name: { type: DataTypes.STRING },
    media_mime_type: { type: DataTypes.STRING },
    reply_to_id: { type: DataTypes.UUID, allowNull: true },
    enriched_mentions: { type: DataTypes.JSON, allowNull: true },
    send_at: { type: DataTypes.DATE, allowNull: false },
    status: { type: DataTypes.ENUM('pending', 'sent', 'canceled', 'failed'), defaultValue: 'pending' },
    sent_message_id: { type: DataTypes.UUID, allowNull: true },   // set once it actually posts
}, {
    indexes: [{ fields: ['status', 'send_at'] }, { fields: ['sender_id'] }],
});

/**
 * Per-recipient read state.
 *
 * Message.status is a single value, which is enough for a DM but cannot express
 * "3 of 7 people read this" in a group. This records one row per reader, so
 * group read counts and "seen by" lists are exact.
 */
const MessageRead = sequelize.define('MessageRead', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    message_id: { type: DataTypes.UUID, allowNull: false },
    container_id: { type: DataTypes.STRING, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },
    read_at: { type: DataTypes.DATE, defaultValue: DataTypes.NOW }
}, {
    indexes: [
        { unique: true, fields: ['message_id', 'user_id'] },
        { fields: ['container_id', 'user_id'] },
        // unreadWhere()'s subquery filters by user_id alone (not message_id
        // or container_id first), which neither index above covers as a
        // leading column — it runs once per channel/DM on every home-feed
        // load and every unread-count check, so this one matters a lot.
        { fields: ['user_id'] },
    ]
});

/**
 * CU AI — the floating-bubble assistant. One flat per-user transcript
 * (not modeled as a channel/DM) since it's a single always-available
 * assistant, not a conversation that needs membership, invites, or
 * multi-party semantics the rest of the messaging system carries.
 */
const AiMessage = sequelize.define('AiMessage', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    user_id: { type: DataTypes.STRING, allowNull: false },
    role: { type: DataTypes.ENUM('user', 'assistant'), allowNull: false },
    text: { type: DataTypes.TEXT, allowNull: false },
    // Set on an assistant reply to an image-generation request — the
    // generated image, saved under /uploads like any other attachment.
    image_url: { type: DataTypes.STRING, allowNull: true },
}, {
    indexes: [{ fields: ['user_id', 'createdAt'] }],
});

const Mention = sequelize.define('Mention', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    message_id: { type: DataTypes.UUID, allowNull: false },
    mentioned_user_id: { type: DataTypes.STRING, allowNull: false },
    source_channel_id: { type: DataTypes.STRING, allowNull: false },
    is_read: { type: DataTypes.BOOLEAN, defaultValue: false }
}, {
    // count({ mentioned_user_id, source_channel_id, is_read }) runs once per
    // channel/DM on every home-feed load, plus the mentions badge/list —
    // no index at all previously, a full table scan on every call.
    indexes: [{ fields: ['mentioned_user_id', 'source_channel_id', 'is_read'] }],
});

const Thread = sequelize.define('Thread', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    parent_message_id: { type: DataTypes.UUID, allowNull: false },
    channel_id: { type: DataTypes.STRING, allowNull: false },
    participant_ids: { type: DataTypes.JSON, defaultValue: [] },
    reply_count: { type: DataTypes.INTEGER, defaultValue: 0 },
    has_unread: { type: DataTypes.BOOLEAN, defaultValue: false },
    last_reply_at: { type: DataTypes.BIGINT }
});

/** "Remind me about this" — a personal, private note tied to a message,
 *  fired once at remind_at via the sweep below, same shape as scheduled
 *  messages (poll on an interval, not a real job queue — fine at this
 *  volume). Never visible to anyone but the user who set it. */
const Reminder = sequelize.define('Reminder', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    user_id: { type: DataTypes.STRING, allowNull: false },
    message_id: { type: DataTypes.UUID, allowNull: false },
    channel_id: { type: DataTypes.STRING, allowNull: false },
    remind_at: { type: DataTypes.BIGINT, allowNull: false },
    fired_at: { type: DataTypes.BIGINT, allowNull: true },
}, {
    indexes: [{ fields: ['user_id', 'fired_at'] }],
});

const Release = sequelize.define('Release', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    version: { type: DataTypes.STRING, allowNull: false },
    build_number: { type: DataTypes.INTEGER, allowNull: false },
    filename: { type: DataTypes.STRING, allowNull: false },
    release_date: { type: DataTypes.DATE, defaultValue: DataTypes.NOW }
});

// --- Apps platform (Slack-style installable apps: OAuth + slash commands) ---

/** A registered application — the client_id/secret pair an app's own backend
 *  uses to request installation via OAuth. Distinct from "installed", which
 *  is what AppInstallation tracks. */
const App = sequelize.define('App', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    name: { type: DataTypes.STRING, allowNull: false },
    description: { type: DataTypes.TEXT, defaultValue: '' },
    icon_url: { type: DataTypes.STRING, defaultValue: '' },
    owner_user_id: { type: DataTypes.STRING, allowNull: false },
    client_id: { type: DataTypes.STRING, unique: true, allowNull: false },
    // Never store the raw secret — only its hash. Shown once, at creation.
    client_secret_hash: { type: DataTypes.STRING, allowNull: false },
    redirect_uris: { type: DataTypes.JSON, defaultValue: [] },   // exact-match only
    scopes: { type: DataTypes.JSON, defaultValue: [] },          // requested, not granted
    is_first_party: { type: DataTypes.BOOLEAN, defaultValue: false },
    status: { type: DataTypes.ENUM('pending', 'approved', 'suspended'), defaultValue: 'approved' },
    // Events API equivalent: which platform events this app wants pushed to
    // it, and where. Currently only 'app_mention' exists. Null/empty webhook
    // means the app receives no events — it's still fully usable via slash
    // commands + POST /api/app/messages without ever setting this.
    event_subscriptions: { type: DataTypes.JSON, defaultValue: [] },
    events_webhook_url: { type: DataTypes.STRING, allowNull: true },
});

/** Short-lived, single-use OAuth authorization code — traded for a token pair at /oauth/token. */
const AppAuthorizationCode = sequelize.define('AppAuthorizationCode', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    code: { type: DataTypes.STRING, unique: true, allowNull: false },
    app_id: { type: DataTypes.UUID, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },   // the admin who consented
    redirect_uri: { type: DataTypes.STRING, allowNull: false },
    scopes: { type: DataTypes.JSON, defaultValue: [] },       // granted, may be <= App.scopes
    code_challenge: { type: DataTypes.STRING, allowNull: true },
    code_challenge_method: { type: DataTypes.STRING, allowNull: true },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    // Set on redemption instead of deleting the row — keeps an audit trail
    // and makes "already used" a normal, expected check rather than a 404.
    used_at: { type: DataTypes.DATE, allowNull: true },
});

/** One issued access/refresh token pair for one installed app. Tokens are
 *  stored hashed — this is a long-lived bearer credential an external
 *  server holds and replays on every call, so a DB leak must not hand out
 *  usable tokens directly. */
const AppToken = sequelize.define('AppToken', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    app_id: { type: DataTypes.UUID, allowNull: false },
    installation_id: { type: DataTypes.UUID, allowNull: false },
    access_token_hash: { type: DataTypes.STRING, unique: true, allowNull: false },
    refresh_token_hash: { type: DataTypes.STRING, unique: true, allowNull: true },
    scopes: { type: DataTypes.JSON, defaultValue: [] },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    refresh_expires_at: { type: DataTypes.DATE, allowNull: true },
    revoked_at: { type: DataTypes.DATE, allowNull: true },
});

/** "App X is installed" — OAuth-level install grants API scopes workspace-
 *  wide; a bot only appears/posts in channels an admin separately adds it
 *  to (a bot-flagged ChannelMember row), so installing an app can never by
 *  itself make its bot start posting anywhere. */
const AppInstallation = sequelize.define('AppInstallation', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    app_id: { type: DataTypes.UUID, allowNull: false },
    installed_by: { type: DataTypes.STRING, allowNull: false },
    workspace_id: { type: DataTypes.STRING, allowNull: true },
    granted_scopes: { type: DataTypes.JSON, defaultValue: [] },
    bot_user_id: { type: DataTypes.STRING, allowNull: true },
    status: { type: DataTypes.ENUM('active', 'revoked'), defaultValue: 'active' },
    revoked_at: { type: DataTypes.DATE, allowNull: true },
}, {
    indexes: [{ fields: ['app_id'] }, { fields: ['workspace_id'] }],
});

/** A slash command an app has registered. Command names are global across
 *  all apps — first to register "/foo" owns it, same as Slack. */
const SlashCommand = sequelize.define('SlashCommand', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    app_id: { type: DataTypes.UUID, allowNull: false },
    command: { type: DataTypes.STRING, unique: true, allowNull: false },   // stored without leading '/'
    description: { type: DataTypes.STRING, defaultValue: '' },
    usage_hint: { type: DataTypes.STRING, defaultValue: '' },
    webhook_url: { type: DataTypes.STRING, allowNull: false },
});

/**
 * Canvas — one persistent doc/wiki page pinned to a channel (Slack's
 * "channel canvas"). Plain text with the same lightweight markdown the
 * rest of the app already renders (bold/italic/links/@mentions) — not a
 * rich block editor. Last-write-wins on save; no realtime collaborative
 * editing (no operational-transform/CRDT layer here) — good enough for
 * "the pinned doc for this channel," which is edited far less often than
 * a chat is typed into.
 */
const Canvas = sequelize.define('Canvas', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channel_id: { type: DataTypes.UUID, allowNull: false, unique: true },   // one canvas per channel, v1
    title: { type: DataTypes.STRING, defaultValue: 'Untitled canvas' },
    body: { type: DataTypes.TEXT('long'), defaultValue: '' },
    created_by: { type: DataTypes.STRING, allowNull: false },
    updated_by: { type: DataTypes.STRING, allowNull: true },
});

/**
 * Workflow Builder — no-code automation, scoped as one trigger + one
 * action per workflow rather than Slack's full multi-step visual canvas.
 * trigger_config/action_config shapes, by type:
 *   message_contains -> { keyword }
 *   member_joined    -> {}
 *   schedule         -> { hour, minute, days: [0-6, 0=Sun] }  (server-local time)
 *   post_message     -> { body }              ({{user}} substitutes the triggering user's name)
 *   add_list_item    -> { list_id, body }     (body becomes the new item's title field)
 */
const Workflow = sequelize.define('Workflow', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channel_id: { type: DataTypes.UUID, allowNull: false },
    name: { type: DataTypes.STRING, allowNull: false },
    created_by: { type: DataTypes.STRING, allowNull: false },
    is_active: { type: DataTypes.BOOLEAN, defaultValue: true },
    trigger_type: { type: DataTypes.ENUM('message_contains', 'member_joined', 'schedule'), allowNull: false },
    trigger_config: { type: DataTypes.JSON, defaultValue: {} },
    action_type: { type: DataTypes.ENUM('post_message', 'add_list_item'), allowNull: false },
    action_config: { type: DataTypes.JSON, defaultValue: {} },
    // Prevents a `schedule` trigger firing twice in the same minute-wide
    // sweep window; unused by the other trigger types (they're event-driven).
    last_run_at: { type: DataTypes.DATE, allowNull: true },
}, {
    indexes: [{ fields: ['channel_id'] }, { fields: ['trigger_type', 'is_active'] }],
});

/**
 * Lists platform (Slack Lists equivalent) — Phase 1: a spreadsheet-style
 * table of items with custom fields, scoped to one channel. Kanban view,
 * subtasks, per-item threads, templates, and workflow automation are later
 * phases, deliberately not modeled yet.
 */
const List = sequelize.define('List', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    channel_id: { type: DataTypes.UUID, allowNull: false },
    name: { type: DataTypes.STRING, allowNull: false },
    icon: { type: DataTypes.STRING, defaultValue: '📋' },
    created_by: { type: DataTypes.STRING, allowNull: false },
}, {
    indexes: [{ fields: ['channel_id'] }],
});

/** One column definition. `options` holds the {id,label,color}[] choices for
 *  select/status/priority/multi_select fields — empty/ignored for every
 *  other type. multi_select stores its value as an array of option ids
 *  instead of a single one — the only field type that does. */
const ListField = sequelize.define('ListField', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    list_id: { type: DataTypes.UUID, allowNull: false },
    name: { type: DataTypes.STRING, allowNull: false },
    type: {
        type: DataTypes.ENUM('text', 'long_text', 'select', 'multi_select', 'status', 'priority', 'date', 'assignee', 'checkbox', 'number'),
        defaultValue: 'text',
    },
    options: { type: DataTypes.JSON, defaultValue: [] },
    position: { type: DataTypes.INTEGER, defaultValue: 0 },
    // Exactly one field per list is the title field — shown first, used as
    // the item's display name everywhere a single label is needed.
    is_title_field: { type: DataTypes.BOOLEAN, defaultValue: false },
}, {
    indexes: [{ fields: ['list_id'] }],
});

/** One row. `values` is keyed by ListField.id — sparse (a field added after
 *  this item exists just has no key yet) rather than needing a migration
 *  every time someone adds a column, matching Slack's own field flexibility. */
const ListItem = sequelize.define('ListItem', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    list_id: { type: DataTypes.UUID, allowNull: false },
    values: { type: DataTypes.JSON, defaultValue: {} },
    position: { type: DataTypes.INTEGER, defaultValue: 0 },
    created_by: { type: DataTypes.STRING, allowNull: false },
    // Null = a top-level item. One level of nesting only, matching Slack's
    // own Lists — a subtask can't itself have subtasks.
    parent_item_id: { type: DataTypes.UUID, allowNull: true },
    // Set when this item was created via "Convert to list item" on a chat
    // message — a soft reference back to it (like reply_to on Message),
    // not a hard FK, so a later-deleted source message doesn't break this.
    source_message_id: { type: DataTypes.UUID, allowNull: true },
}, {
    indexes: [{ fields: ['list_id'] }, { fields: ['parent_item_id'] }],
});

/** One comment on one list item — "every item has a dedicated thread"
 *  (Slack's phrasing). Deliberately a lighter model than Message (no
 *  attachments/reactions/edit-history yet) — text-only comments cover the
 *  essential case; richer comments are a later pass if this gets used. */
const ListItemComment = sequelize.define('ListItemComment', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    list_item_id: { type: DataTypes.UUID, allowNull: false },
    user_id: { type: DataTypes.STRING, allowNull: false },
    user_name: { type: DataTypes.STRING, allowNull: false },
    user_avatar_url: { type: DataTypes.STRING, allowNull: true },
    body: { type: DataTypes.TEXT, allowNull: false },
}, {
    indexes: [{ fields: ['list_item_id'] }],
});

const Status = sequelize.define('Status', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    userId: { type: DataTypes.STRING, allowNull: false },
    userName: DataTypes.STRING,
    mediaUrl: { type: DataTypes.STRING, allowNull: false },
    caption: { type: DataTypes.TEXT, defaultValue: '' },
    type: { type: DataTypes.STRING, defaultValue: 'image' },
    mentions: { type: DataTypes.JSON, defaultValue: [] },
    expiresAt: { type: DataTypes.DATE }
});

// One-time codes for the email sign-in flow. Keyed by email so a fresh
// request overwrites any still-pending code rather than accumulating rows.
const EmailOtp = sequelize.define('EmailOtp', {
    email: { type: DataTypes.STRING, primaryKey: true },
    code_hash: { type: DataTypes.STRING, allowNull: false },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    attempts: { type: DataTypes.INTEGER, defaultValue: 0 },
    last_sent_at: { type: DataTypes.DATE, allowNull: false },
});

/** blocker_id blocked blocked_id — checked both directions on every DM
 *  send (see POST /api/messages), so it doesn't matter which of the two
 *  people initiated the block. */
const Block = sequelize.define('Block', {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    blocker_id: { type: DataTypes.STRING, allowNull: false },
    blocked_id: { type: DataTypes.STRING, allowNull: false },
}, {
    indexes: [{ unique: true, fields: ['blocker_id', 'blocked_id'] }],
});

// Same shape as EmailOtp, kept separate so a normal sign-in code request
// and a 2FA-step/enrollment code never collide or get mixed up for the
// same address.
const TwoFactorCode = sequelize.define('TwoFactorCode', {
    email: { type: DataTypes.STRING, primaryKey: true },
    code_hash: { type: DataTypes.STRING, allowNull: false },
    expires_at: { type: DataTypes.DATE, allowNull: false },
    attempts: { type: DataTypes.INTEGER, defaultValue: 0 },
    last_sent_at: { type: DataTypes.DATE, allowNull: false },
});

const TypingStatus = sequelize.define('TypingStatus', {
    channelId: { type: DataTypes.STRING, primaryKey: true },
    userId: { type: DataTypes.STRING, primaryKey: true },
    userName: { type: DataTypes.STRING },
    lastTypedAt: { type: DataTypes.BIGINT }
});

// Relationships
Workspace.hasMany(Channel, { foreignKey: 'workspace_id', as: 'channels' });
Channel.belongsTo(Workspace, { foreignKey: 'workspace_id' });
Channel.hasMany(ChannelMember, { foreignKey: 'channelId', as: 'members' });

Message.hasMany(Mention, { foreignKey: 'message_id', as: 'mentions' });
Mention.belongsTo(Message, { foreignKey: 'message_id' });
// mentioned_user_id holds a User.id; joining on phone returned nothing once
// identity moved off phone numbers.
Mention.belongsTo(User, { foreignKey: 'mentioned_user_id', targetKey: 'id', as: 'user' });

// SYNC
sequelize.authenticate()
    .then(async () => {
        // DB_SYNC controls how much the process is allowed to change the schema
        // on boot. 'alter' rewrites live tables to match the models on every
        // restart — combined with a crash loop that is a lot of unattended DDL,
        // and it silently drops anything the models no longer describe.
        //
        //   alter  - reconcile existing tables (dev, and pre-launch only)
        //   safe   - create missing tables, never modify existing ones (default)
        //   off    - touch nothing; schema is managed entirely by migrations
        const mode = process.env.DB_SYNC || 'safe';
        if (mode === 'off') {
            console.log('✅ MySQL Connected (DB_SYNC=off — schema untouched)');
        } else if (mode === 'alter') {
            console.warn('⚠️ DB_SYNC=alter — altering live tables to match models. Not for production.');
            await sequelize.sync({ alter: true });
            console.log('✅ MySQL Connected & Schema Altered');
        } else {
            await sequelize.sync();
            console.log('✅ MySQL Connected & Schema Synced (missing tables created; existing left alone)');
        }

        const [ws] = await Workspace.findOrCreate({
            where: { slug: 'cu-orbit' },
            defaults: { name: "Let's Connect", slug: 'cu-orbit' }
        });

        const [genChannel] = await Channel.findOrCreate({
            where: { name: 'general', workspace_id: ws.id },
            defaults: {
                name: 'general', workspace_id: ws.id, type: 'public',
                invite_code: crypto.randomBytes(4).toString('hex'), created_by: 'system'
            }
        });

        // Schema drift is silent otherwise: a missing table only shows up as a
        // failing endpoint later, which is how MessageReads went unnoticed.
        for (const model of [User, Channel, Message, MessageRead, ChannelMember]) {
            const table = model.getTableName();
            const [rows] = await sequelize.query(
                `SELECT COUNT(*) AS n FROM information_schema.TABLES
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}'`
            );
            if (!Number(rows[0]?.n)) {
                console.error(`❌ Missing table '${table}'. Run the migrations in server/migrations/ before serving traffic.`);
            }
        }

        // Membership is keyed on User.id. This used u.phone, which is null for
        // every SSO account — so it threw on the first such user and abandoned
        // the rest of the loop, leaving people out of #general entirely.
        const users = await User.findAll({ attributes: ['id'] });
        for (const u of users) {
            await ChannelMember.findOrCreate({
                where: { channelId: genChannel.id, userId: u.id },
                defaults: { channelId: genChannel.id, userId: u.id, role: 'member' }
            }).catch((e) => console.warn(`[seed] could not add ${u.id} to #general:`, e.message));
        }
    })
    .catch(err => {
        // Not necessarily a connection problem: seeding and schema errors land
        // here too, and calling them all "MySQL Offline" sent us looking in the
        // wrong place.
        const connectionIssue = /ECONNREFUSED|Access denied|ETIMEDOUT|getaddrinfo/i.test(err.message);
        console.warn(connectionIssue ? '⚠️ MySQL Offline:' : '⚠️ Startup error:', err.message);
    });

// There's no push-notification service in this app (no APNs/FCM) — a mention
// alert can only reach someone through their own live socket connection, the
// same channel presence/unread-changed already uses.
async function routeMentionNotification(user, message) {
    realtime.toUser(user.id, 'mentioned', {
        message_id: message.id,
        container_id: message.channelId || message.dm_id,
        sender_name: message.senderName,
        text: message.body,
    });
    // A mention cuts through a muted channel/DM (matching Slack's default —
    // muting a channel doesn't silence being personally called out in it),
    // but global DND still wins: DND means "don't notify me," full stop.
    if (isUserDnd(user)) return;
    sendPushNotification(user, {
        title: `${message.senderName} mentioned you`,
        body: message.body || '',
        data: { container_id: message.channelId || message.dm_id, message_id: message.id },
        tag: `mention-${message.channelId || message.dm_id}`,
    });
}

/** A per-conversation mute is "on" only while not past its optional expiry —
 *  a lapsed "mute for 1h" silently reverts to unmuted rather than needing a
 *  cron job to flip it back. */
function isConversationMuted(pref) {
    if (!pref || !pref.isMuted) return false;
    if (pref.mutedUntil && new Date(pref.mutedUntil).getTime() < Date.now()) return false;
    return true;
}

function isUserDnd(user) {
    return !!(user?.dnd_until && new Date(user.dnd_until).getTime() > Date.now());
}

/**
 * Sends one push notification via Expo's push API — the same channel Expo's
 * own client-side getExpoPushTokenAsync() ultimately delivers through
 * (FCM on Android under the hood), so the server only ever talks to Expo,
 * never to Firebase directly. Best-effort: a missing token, an unreachable
 * Expo endpoint, or a dead/uninstalled-app token must never break message
 * sending — this always resolves, never throws into its caller.
 */
async function sendPushNotification(user, { title, body, data, tag }) {
    if (!user?.push_token) return;
    try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
            // `tag` (Android-only) replaces any already-displayed notification
            // sharing it, so a burst of messages from the same conversation
            // collapses into one updated notification instead of stacking —
            // the same thing web does with Notification's own `tag` option.
            const resp = await fetch('https://exp.host/--/api/v2/push/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
                body: JSON.stringify([{ to: user.push_token, title, body: (body || '').slice(0, 180), data, sound: 'default', channelId: 'default', tag: tag || undefined }]),
                signal: controller.signal,
            });
            const result = await resp.json().catch(() => null);
            // DeviceNotRegistered means the app was uninstalled or the token
            // rotated — clear it so future sends don't keep paying the
            // round-trip for a token that will never work again.
            const status = result?.data?.[0]?.status;
            if (status === 'error' && result?.data?.[0]?.details?.error === 'DeviceNotRegistered') {
                await User.update({ push_token: null }, { where: { id: user.id } });
            }
        } finally {
            clearTimeout(timeout);
        }
    } catch (e) {
        console.error('[push]', e.message);
    }
}

// --- LANDING PAGE & APK DOWNLOAD ---
const packageJson = require('./package.json');

app.get('/', async (req, res) => {
    const userAgent = req.get('User-Agent');
    const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(userAgent);

    // Detailed OS Detection for Web
    let osName = "Web Device";
    if (userAgent.indexOf("Win") != -1) osName = "Windows PC";
    else if (userAgent.indexOf("Mac") != -1) osName = "macOS Device";
    else if (userAgent.indexOf("Linux") != -1) osName = "Linux System";

    // Degrade to an empty version list if the DB is unreachable — the landing page
    // must still render rather than taking the process down with it.
    let history = [];
    try {
        history = await Release.findAll({ order: [['build_number', 'DESC']] });
    } catch (e) {
        console.error('Landing page: could not load release history —', e.message);
    }

    if (req.query.download === 'true') {
        // Always the newest build — there is no version picker on the page
        // anymore, and per-version files aren't kept on this server anyway
        // (only the current cu_orbit.apk is), so an explicit ?v= would only
        // ever resolve back to the same file regardless.
        const release = history[0];
        // Re-validate at the point of use: rows predating the check above, or
        // written by any other path, must not be able to escape the directory.
        const downloads = path.join(__dirname, 'downloads');
        let name = release && isSafeApkName(release.filename) ? release.filename : 'cu_orbit.apk';
        let apkPath = path.join(downloads, name);
        if (!apkPath.startsWith(downloads + path.sep)) {
            return res.status(400).send('Invalid release');
        }
        // Only cu_orbit.apk is tracked in git; per-version copies exist on the
        // build machine but not necessarily here. Registering a release must not
        // break the download, so fall back to the current build.
        if (!fs.existsSync(apkPath)) {
            console.warn(`[download] ${name} is registered but missing — serving cu_orbit.apk`);
            name = 'cu_orbit.apk';
            apkPath = path.join(downloads, name);
        }
        if (!fs.existsSync(apkPath)) {
            return res.status(404).send('No build is available to download yet.');
        }
        // The download URL itself never changes (always /?download=true), so
        // without this a browser or Android's download manager can silently
        // reuse a previously-downloaded file for a new build and never touch
        // the network at all — exactly the stale-APK bug that cost real
        // debugging time. Forcing no-cache isn't enough on its own either
        // (some download managers key on the visible filename, not headers),
        // so the served filename also carries the build number — a genuinely
        // different name for every release, which is also just useful for a
        // human glancing at their Downloads folder to tell builds apart.
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.set('Pragma', 'no-cache');
        const downloadName = release ? name.replace(/\.apk$/i, `-build${release.build_number}.apk`) : name;
        return res.download(apkPath, downloadName);
    }

    res.send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Let's Connect | Centurion University Messaging</title>
            <meta name="description" content="Let's Connect — real-time messaging, channels, and an app platform built for Centurion University.">
            <script>
                if (localStorage.getItem('lc-theme') === 'dark') document.documentElement.classList.add('dark');
            </script>
            <script src="https://cdn.tailwindcss.com"></script>
            <link href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css" rel="stylesheet">
            <link rel="preconnect" href="https://fonts.googleapis.com">
            <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
            <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Newsreader:opsz,wght@6..72,500;6..72,600&display=swap" rel="stylesheet">
            <style>
                :root {
                    --bg: #f7fbfa; --paper: #ffffff; --paper-2: #eef6f4;
                    --ink: #102f36; --muted: #587279; --line: #d5e3e0;
                    --navy: #082b35; --navy-2: #0d3e49;
                    --mint: #8ee6c6; --mint-deep: #1a8e72;
                    --coral: #ff795f; --yellow: #f5c95e;
                    --code-bg: #0b1220; --code-text: #dce4f5; --code-border: #1d2740;
                    --shadow: 0 24px 70px rgba(8,43,53,.13);
                    --soft-shadow: 0 10px 32px rgba(8,43,53,.08);
                }
                html.dark {
                    --bg: #071b20; --paper: #0d252c; --paper-2: #12323a;
                    --ink: #edf8f5; --muted: #a9c3c4; --line: #24444a;
                    --navy: #061a1f; --navy-2: #0c313a;
                    --mint: #72d7b7; --mint-deep: #6bd2b3;
                    --coral: #ff876f; --yellow: #f5c95e;
                    --code-bg: #060a14; --code-text: #dce4f5; --code-border: #1d2740;
                    --shadow: 0 24px 70px rgba(0,0,0,.35);
                    --soft-shadow: 0 10px 32px rgba(0,0,0,.22);
                }
                * { box-sizing: border-box; }
                html { scroll-behavior: smooth; }
                body { margin: 0; background: var(--bg); color: var(--ink); font-family: 'DM Sans', sans-serif; line-height: 1.55; transition: background .25s, color .25s; overflow-x: hidden; }
                .font-display { font-family: 'Newsreader', serif; font-weight: 600; letter-spacing: -.03em; }
                .bg-page { background: var(--bg); }
                .bg-alt { background: var(--paper-2); }
                .bg-card { background: var(--paper); }
                .border-tok { border-color: var(--line); }
                .text-body { color: var(--ink); }
                .text-muted-tok { color: var(--muted); }
                .text-faint-tok { color: var(--muted); opacity: .8; }
                .text-accent-tok { color: var(--mint-deep); }
                .bg-accent-tok { background: var(--mint-deep); }
                .bg-accent-soft { background: color-mix(in srgb, var(--mint) 35%, var(--paper)); }

                .shell { width: min(1180px, calc(100% - 40px)); margin-inline: auto; }
                header.nav { background: color-mix(in srgb, var(--bg) 88%, transparent); border-color: var(--line); backdrop-filter: blur(16px); }
                .btn { min-height: 44px; padding: 0 18px; border-radius: 999px; border: 1px solid transparent; display: inline-flex; align-items: center; justify-content: center; gap: 9px; text-decoration: none; font-weight: 700; font-size: 14px; cursor: pointer; transition: transform .2s ease, background .2s ease; }
                .btn:hover { transform: translateY(-2px); }
                .btn-primary { background: var(--coral); color: #23100c; letter-spacing: .01em; }
                .btn-dark { background: var(--navy); color: #fff; }
                .btn-ghost { border-color: var(--line); background: var(--paper); color: var(--ink); }
                .btn-shine { position: relative; overflow: hidden; }
                .btn-shine::after { content: ''; position: absolute; top: -50%; left: -50%; width: 200%; height: 200%; background: linear-gradient(45deg, transparent, rgba(255,255,255,0.35), transparent); transform: rotate(45deg); transition: 0.5s; }
                .btn-shine:hover::after { left: 120%; }
                .text-link { border: 0; background: none; cursor: pointer; font-weight: 700; text-decoration: underline; text-underline-offset: 5px; }

                .pulse-mark { width: 28px; height: 18px; position: relative; flex-shrink: 0; }
                .pulse-mark span { position: absolute; width: 7px; border-radius: 999px; bottom: 0; background: var(--mint-deep); }
                .pulse-mark span:nth-child(1) { left: 0; height: 10px; }
                .pulse-mark span:nth-child(2) { left: 10px; height: 18px; background: var(--coral); }
                .pulse-mark span:nth-child(3) { left: 20px; height: 13px; }

                .theme-toggle { width: 38px; height: 38px; border-radius: 10px; border: 1px solid var(--line); background: var(--paper); display: flex; align-items: center; justify-content: center; cursor: pointer; color: var(--muted); transition: border-color .2s, color .2s; }
                .theme-toggle:hover { color: var(--mint-deep); border-color: color-mix(in srgb, var(--mint-deep) 40%, var(--line)); }
                .theme-toggle .fa-sun { display: none; }
                html.dark .theme-toggle .fa-sun { display: inline; }
                html.dark .theme-toggle .fa-moon { display: none; }

                .hero { position: relative; padding: 86px 0 42px; }
                .hero:before { content: ""; position: absolute; width: 420px; height: 420px; left: -260px; top: -110px; border-radius: 50%; border: 85px solid color-mix(in srgb, var(--mint) 30%, transparent); pointer-events: none; }
                .hero-copy { text-align: center; max-width: 880px; margin: 0 auto; position: relative; z-index: 2; }
                .eyebrow { display: inline-flex; align-items: center; gap: 9px; margin-bottom: 22px; font-size: 13px; font-weight: 700; color: var(--mint-deep); }
                .eyebrow:before { content: ""; width: 28px; height: 2px; background: currentColor; }
                h1 { font-family: 'Newsreader', serif; font-size: clamp(46px, 7vw, 84px); line-height: .97; letter-spacing: -.04em; margin: 0 0 28px; font-weight: 600; }
                h1 em { font-style: italic; color: var(--coral); }
                .hero-lede { max-width: 670px; margin: 0 auto 30px; font-size: clamp(17px, 2vw, 21px); color: var(--muted); }
                .hero-ctas { display: flex; gap: 12px; justify-content: center; flex-wrap: wrap; }
                .proof-line { margin-top: 22px; color: var(--muted); font-size: 13px; display: flex; justify-content: center; align-items: center; gap: 12px; flex-wrap: wrap; }
                .mini-faces { display: flex; }
                .mini-faces span { width: 28px; height: 28px; border-radius: 50%; border: 2px solid var(--bg); display: grid; place-items: center; color: #071b20; font-weight: 800; font-size: 10px; margin-left: -7px; }
                .mini-faces span:first-child { margin-left: 0; background: var(--yellow); }
                .mini-faces span:nth-child(2) { background: var(--mint); }
                .mini-faces span:nth-child(3) { background: #b6d7ff; }
                .mini-faces span:nth-child(4) { background: #ffc3b6; }

                .product-stage { margin-top: 70px; position: relative; }
                .stage-card { background: var(--navy); border-radius: 34px; padding: 22px; box-shadow: var(--shadow); position: relative; overflow: hidden; }
                .stage-card:before { content: ""; position: absolute; width: 260px; height: 260px; right: -40px; bottom: -160px; border: 55px solid rgba(142,230,198,.18); border-radius: 50%; }
                .window { border-radius: 17px; background: #f7faf9; display: grid; grid-template-columns: 210px 1fr 270px; min-height: 500px; overflow: hidden; color: #16363e; position: relative; z-index: 1; }
                .app-sidebar { background: #0c3b45; color: #c9dfdf; padding: 18px 15px; }
                .traffic { display: flex; gap: 6px; margin-bottom: 24px; }
                .traffic i { width: 9px; height: 9px; border-radius: 50%; background: #5e7a7f; }
                .traffic i:first-child { background: #ff8068; }
                .traffic i:nth-child(2) { background: #f5c95e; }
                .traffic i:nth-child(3) { background: #7cdbb9; }
                .workspace-name { color: white; font-size: 15px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; margin-bottom: 22px; }
                .presence { width: 7px; height: 7px; border-radius: 50%; background: #72d7b7; box-shadow: 0 0 0 3px rgba(114,215,183,.15); }
                .side-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .1em; opacity: .65; margin: 18px 8px 7px; }
                .channel { padding: 8px 9px; border-radius: 8px; display: flex; gap: 9px; align-items: center; font-size: 12px; margin-bottom: 2px; }
                .channel.active { background: #175261; color: white; }
                .channel .hash { opacity: .55; }
                .dm-dot { width: 7px; height: 7px; border-radius: 50%; background: #68d1ad; }
                .app-main { min-width: 0; background: white; }
                .app-head { height: 62px; border-bottom: 1px solid #dce7e5; padding: 13px 19px; display: flex; justify-content: space-between; align-items: center; }
                .app-head strong { display: block; font-size: 14px; }
                .app-head small { color: #6c858a; }
                .head-avatars { display: flex; }
                .head-avatars span { width: 28px; height: 28px; border-radius: 50%; display: grid; place-items: center; background: #dff0eb; font-size: 9px; font-weight: 800; margin-left: -7px; border: 2px solid white; }
                .message-list { padding: 20px; }
                .msg { display: grid; grid-template-columns: 36px 1fr; gap: 11px; margin-bottom: 20px; }
                .avatar { width: 36px; height: 36px; border-radius: 11px; display: grid; place-items: center; color: #16363e; font-weight: 800; font-size: 11px; background: #a6ebd3; }
                .msg:nth-child(2) .avatar { background: #ffc2b5; }
                .msg:nth-child(3) .avatar { background: #f7d778; }
                .msg-meta { font-size: 12px; color: #769095; margin-bottom: 4px; }
                .msg-meta strong { color: #183840; margin-right: 8px; }
                .msg p { font-size: 12px; margin: 0; line-height: 1.55; }
                .composer { margin: 10px 20px 20px; height: 46px; border: 1px solid #cfdfdc; border-radius: 11px; color: #91a3a5; font-size: 12px; padding: 13px 15px; display: flex; justify-content: space-between; }
                .thread { background: #eef5f3; border-left: 1px solid #d8e5e3; padding: 18px; }
                .thread-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 18px; font-size: 13px; }
                .thread-head button { border: 0; background: transparent; font-size: 18px; }
                .thread .msg { grid-template-columns: 31px 1fr; gap: 8px; margin-bottom: 17px; }
                .thread .avatar { width: 31px; height: 31px; border-radius: 9px; font-size: 9px; }
                .call-card { background: #0f3c47; color: white; border-radius: 14px; padding: 12px; margin-top: 18px; }
                .call-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
                .call-person { aspect-ratio: 1.1; border-radius: 9px; background: #1b5867; display: grid; place-items: center; font-size: 11px; color: #b7d6d8; }
                .call-person:first-child { background: #2f6d79; }
                .call-controls { display: flex; justify-content: center; gap: 7px; margin-top: 10px; }
                .call-controls i { width: 22px; height: 22px; background: rgba(255,255,255,.12); border-radius: 50%; }
                .call-controls i:last-child { background: var(--coral); }
                .float-note { position: absolute; z-index: 3; background: var(--paper); border: 1px solid var(--line); box-shadow: var(--soft-shadow); border-radius: 15px; padding: 13px 16px; display: flex; align-items: center; gap: 11px; font-size: 12px; font-weight: 700; color: var(--ink); }
                .float-note.one { left: -24px; top: 18%; }
                .float-note.two { right: -16px; bottom: 12%; }
                .float-icon { width: 31px; height: 31px; border-radius: 10px; display: grid; place-items: center; background: color-mix(in srgb, var(--mint) 40%, var(--paper)); color: var(--mint-deep); }

                .trust { padding: 42px 0 84px; }
                .trust-line { border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 21px 0; display: flex; justify-content: space-between; gap: 24px; align-items: center; flex-wrap: wrap; }
                .trust-line p { margin: 0; font-size: 13px; color: var(--muted); font-weight: 600; }
                .campuses { display: flex; gap: 28px; flex-wrap: wrap; justify-content: flex-end; }
                .campuses span { color: var(--ink); font-weight: 700; font-size: 13px; display: flex; gap: 7px; align-items: center; }
                .campuses i { width: 8px; height: 8px; background: var(--mint-deep); transform: rotate(45deg); }

                section { padding: 92px 0; }
                .section-head { text-align: center; max-width: 720px; margin: 0 auto 48px; }
                .section-head h2 { font-family: 'Newsreader', serif; font-size: clamp(36px, 4.5vw, 54px); line-height: 1.04; letter-spacing: -.03em; margin: 10px 0 0; }
                .section-head p { margin: 14px 0 0; color: var(--muted); font-size: 16px; }

                .feature-grid { display: grid; grid-template-columns: repeat(12, 1fr); gap: 16px; }
                .feature-card { border: 1px solid var(--line); background: var(--paper); padding: 28px; min-height: 220px; position: relative; overflow: hidden; box-shadow: var(--soft-shadow); }
                .feature-card:nth-child(1) { grid-column: span 7; border-radius: 28px 8px 28px 8px; background: var(--navy); color: white; }
                .feature-card:nth-child(2) { grid-column: span 5; border-radius: 8px 28px 8px 28px; }
                .feature-card:nth-child(3), .feature-card:nth-child(4), .feature-card:nth-child(5) { grid-column: span 4; border-radius: 20px; }
                .feature-icon-chip { width: 44px; height: 44px; border-radius: 13px; display: grid; place-items: center; background: var(--paper-2); color: var(--mint-deep); margin-bottom: 30px; }
                .feature-card:first-child .feature-icon-chip { background: rgba(255,255,255,.12); color: var(--mint); }
                .feature-card h3 { font-size: 18px; margin: 0 0 8px; }
                .feature-card p { color: var(--muted); margin: 0; font-size: 14px; max-width: 390px; }
                .feature-card:first-child p { color: #b7d0d2; }
                .orbit { position: absolute; width: 190px; height: 190px; border: 1px solid rgba(142,230,198,.3); border-radius: 50%; right: -40px; bottom: -60px; }

                .step-card { background: var(--paper); border: 1px solid var(--line); box-shadow: var(--soft-shadow); border-radius: 20px; padding: 30px; position: relative; }
                .step-num { font-family: 'Newsreader', serif; font-weight: 600; color: var(--coral); font-size: 34px; display: block; margin-bottom: 20px; }
                .step-card h3 { font-size: 18px; margin: 0 0 8px; color: var(--ink); }
                .step-card p { color: var(--muted); font-size: 14px; margin: 0; }

                code.inline { background: var(--paper-2); color: var(--mint-deep); padding: 1px 7px; border-radius: 5px; font-family: ui-monospace, 'IBM Plex Mono', monospace; font-size: 0.88em; }
                pre.code-block { background: var(--code-bg); border: 1px solid var(--code-border); border-radius: 12px; padding: 18px 20px; overflow-x: auto; font-family: ui-monospace, 'IBM Plex Mono', monospace; font-size: 12.5px; line-height: 1.7; color: var(--code-text); box-shadow: var(--soft-shadow); }

                .showcase { background: var(--navy); color: white; }
                .showcase .section-head p { color: #aac4c7; }
                .showcase .section-head h2 { color: white; }
                .tabs { display: inline-flex; background: #0e3c46; padding: 5px; border-radius: 999px; gap: 4px; margin: 0 auto 28px; }
                .tab { border: 0; background: transparent; color: #b4ced0; padding: 10px 18px; border-radius: 999px; cursor: pointer; font-weight: 700; font-size: 13px; }
                .tab.active { background: var(--mint); color: #082b35; }
                .tabs-wrap { text-align: center; }
                .demo-panel { background: #f7faf9; color: #17363e; border-radius: 24px; min-height: 420px; overflow: hidden; display: none; box-shadow: 0 24px 70px rgba(0,0,0,.28); }
                .demo-panel.active { display: grid; }
                .chat-demo { grid-template-columns: 180px 1fr; }
                .demo-mini-side { background: #154550; padding: 25px 18px; color: #c8dfe0; }
                .demo-mini-side h4 { color: white; margin: 0 0 28px; font-size: 14px; }
                .mini-row { height: 10px; border-radius: 9px; background: rgba(255,255,255,.12); margin: 15px 0; }
                .mini-row.active { background: var(--mint); width: 80%; }
                .demo-feed { padding: 36px; }
                .demo-feed h3 { font-size: 20px; padding-bottom: 20px; border-bottom: 1px solid #d6e3e1; margin: 0 0 20px; }
                .demo-post { display: flex; gap: 13px; margin: 22px 0; max-width: 670px; }
                .demo-post .avatar { flex: 0 0 auto; }
                .lines { flex: 1; }
                .lines b { font-size: 12px; display: block; margin-bottom: 8px; }
                .lines i { height: 9px; display: block; background: #dce9e7; border-radius: 5px; margin: 7px 0; font-style: normal; }
                .lines i:nth-child(2) { width: 92%; } .lines i:nth-child(3) { width: 68%; }
                .video-demo { padding: 22px; grid-template-columns: 1fr 1fr; gap: 12px; background: #092f39; }
                .video-tile { border-radius: 17px; background: #154f5c; color: #bfdbdc; display: grid; place-items: center; position: relative; min-height: 170px; }
                .video-tile span { width: 64px; height: 64px; display: grid; place-items: center; border-radius: 20px; background: var(--mint); color: #12363e; font-weight: 800; font-size: 20px; }
                .video-tile:nth-child(2) span { background: #ffd179; }
                .video-tile:nth-child(3) span { background: #ff9d89; }
                .video-tile:nth-child(4) span { background: #b6d7ff; }
                .video-tile small { position: absolute; left: 16px; bottom: 13px; font-weight: 700; }
                .files-demo { padding: 32px; grid-template-columns: 1fr; }
                .files-top { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #d8e6e3; padding-bottom: 20px; }
                .file-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; padding-top: 24px; }
                .doc { border: 1px solid #d5e3e0; border-radius: 14px; padding: 18px; }
                .doc-icon { width: 40px; height: 48px; border-radius: 7px; display: grid; place-items: center; background: #e1f2ed; color: #1f8a70; font-size: 10px; font-weight: 800; margin-bottom: 24px; }
                .doc b { display: block; font-size: 13px; margin-bottom: 5px; }
                .doc small { color: #718b90; }

                .voices { background: var(--paper); }
                .quote-grid { display: grid; grid-template-columns: 1.2fr .9fr .9fr; gap: 16px; }
                .quote { padding: 30px; border: 1px solid var(--line); border-radius: 18px; }
                .quote:first-child { background: var(--yellow); color: #263333; border-color: transparent; }
                .quote blockquote { font-family: 'Newsreader', serif; font-size: 22px; line-height: 1.28; margin: 0 0 32px; }
                .quote:first-child blockquote { font-size: 28px; }
                .quote-person { display: flex; gap: 11px; align-items: center; }
                .quote-person b { display: block; font-size: 13px; }
                .quote-person span { display: block; color: var(--muted); font-size: 11px; }
                .quote:first-child .quote-person span { color: #526163; }

                .cta-box { background: var(--coral); color: #24120f; padding: 60px; border-radius: 40px 10px 40px 10px; display: grid; grid-template-columns: 1fr auto; gap: 40px; align-items: center; position: relative; overflow: hidden; }
                .cta-box:after { content: ""; width: 190px; height: 190px; border: 36px solid rgba(255,255,255,.22); border-radius: 50%; position: absolute; right: 170px; bottom: -125px; }
                .cta-box h2 { font-family: 'Newsreader', serif; font-size: clamp(34px, 4.5vw, 52px); line-height: 1.04; letter-spacing: -.03em; margin: 0; max-width: 620px; }
                .cta-box .btn { position: relative; z-index: 2; background: #fff; color: #142f35; }

                footer.site-footer { background: var(--navy); color: white; padding: 58px 0 30px; }
                .footer-grid { display: grid; grid-template-columns: 2fr repeat(3, 1fr); gap: 44px; padding-bottom: 48px; }
                .footer-intro { max-width: 320px; }
                .footer-intro p { color: #aac3c5; font-size: 14px; margin-top: 18px; }
                .footer-col h3 { font-size: 12px; text-transform: uppercase; letter-spacing: .1em; color: var(--mint); margin-bottom: 16px; }
                .footer-col a { display: block; color: #bed0d2; text-decoration: none; font-size: 13px; margin: 11px 0; }
                .footer-col a:hover { color: white; }
                .footer-bottom { border-top: 1px solid rgba(255,255,255,.12); padding-top: 23px; display: flex; justify-content: space-between; gap: 20px; color: #8eaeb1; font-size: 12px; flex-wrap: wrap; }

                .reveal { opacity: 0; transform: translateY(18px); transition: opacity .7s ease, transform .7s ease; }
                .reveal.in-view { opacity: 1; transform: translateY(0); }
                .hero-in { animation: heroIn .8s ease both; }
                .hero-in-delay-1 { animation: heroIn .8s .12s ease both; }
                .hero-in-delay-2 { animation: heroIn .8s .24s ease both; }
                @keyframes heroIn { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }
                @media (prefers-reduced-motion: reduce) {
                    .reveal, .hero-in, .hero-in-delay-1, .hero-in-delay-2 { animation: none !important; transition: none !important; opacity: 1 !important; transform: none !important; }
                }

                @media (max-width: 900px) {
                    .window { grid-template-columns: 170px 1fr; min-height: 460px; }
                    .thread { display: none; }
                    .feature-card:nth-child(1), .feature-card:nth-child(2) { grid-column: span 6; }
                    .feature-card:nth-child(3), .feature-card:nth-child(4), .feature-card:nth-child(5) { grid-column: span 4; }
                    .quote-grid { grid-template-columns: 1fr 1fr; }
                    .quote:first-child { grid-column: span 2; }
                    .cta-box { grid-template-columns: 1fr; padding: 44px; }
                    .footer-grid { grid-template-columns: 1.5fr 1fr 1fr; }
                    .footer-intro { grid-column: span 3; }
                }
                @media (max-width: 640px) {
                    .shell { width: min(100% - 28px, 1180px); }
                    h1 { font-size: clamp(42px, 14vw, 60px); }
                    .hero-ctas .btn, .hero-ctas .text-link { width: 100%; min-height: 48px; }
                    .product-stage { margin-top: 48px; }
                    .stage-card { padding: 9px; border-radius: 20px; }
                    .window { grid-template-columns: 1fr; min-height: 440px; }
                    .app-sidebar { display: none; }
                    .float-note.one { top: -17px; left: 6px; }
                    .float-note.two { bottom: -16px; right: 6px; }
                    .feature-grid { grid-template-columns: 1fr; }
                    .feature-card:nth-child(n) { grid-column: auto; min-height: auto; border-radius: 18px; }
                    .tabs { width: 100%; }
                    .tab { flex: 1; padding-inline: 9px; }
                    .chat-demo { grid-template-columns: 1fr; }
                    .demo-mini-side { display: none; }
                    .video-demo { grid-template-columns: 1fr; }
                    .video-tile:nth-child(n+3) { display: none; }
                    .file-grid { grid-template-columns: 1fr; }
                    .quote-grid { grid-template-columns: 1fr; }
                    .quote:first-child { grid-column: auto; }
                    .cta-box { padding: 36px 24px; border-radius: 28px 8px; }
                    .cta-box .btn { width: 100%; }
                    .footer-grid { grid-template-columns: 1fr 1fr; gap: 30px 20px; }
                    .footer-intro { grid-column: span 2; }
                    .footer-bottom { flex-direction: column; }
                }
            </style>
        </head>
        <body class="bg-page min-h-screen">

            <!-- NAV -->
            <header class="nav sticky top-0 z-30 border-b">
                <nav class="shell" style="min-height:70px; display:flex; align-items:center; justify-content:space-between; gap:24px;">
                    <a href="/" class="flex items-center gap-2.5">
                        <div class="pulse-mark" aria-hidden="true"><span></span><span></span><span></span></div>
                        <span class="font-display text-body text-lg font-semibold">Let's Connect</span>
                    </a>
                    <div class="text-muted-tok hidden items-center gap-8 text-sm font-medium sm:flex">
                        <a href="#features" class="hover:text-accent-tok">Features</a>
                        <a href="#apps" class="hover:text-accent-tok">Apps &amp; Integrations</a>
                        <a href="#guide" class="hover:text-accent-tok">Developer Guide</a>
                        <a href="#download" class="hover:text-accent-tok">Download</a>
                    </div>
                    <div class="flex items-center gap-3">
                        <button class="theme-toggle" onclick="lcToggleTheme()" aria-label="Toggle dark mode">
                            <i class="fa-solid fa-moon"></i>
                            <i class="fa-solid fa-sun"></i>
                        </button>
                        <a href="/portal" class="btn btn-dark">Open Web Portal</a>
                    </div>
                </nav>
            </header>

            <!-- HERO -->
            <section class="hero">
                <div class="shell">
                    <div class="hero-copy">
                        <div class="eyebrow">System Detected: ${osName}</div>
                        <h1 class="hero-in-delay-1">Turn campus conversations into <em>real momentum.</em></h1>
                        <p class="hero-in-delay-1 hero-lede">Real-time messaging, channels, and an app platform — built for Centurion University, not adapted from someone else's.</p>

                        <div class="hero-in-delay-2 hero-ctas">
                            <a class="btn btn-shine btn-primary" href="/?download=true">
                                <i class="fa-brands fa-android" aria-hidden="true"></i> Android
                            </a>
                            <a class="btn btn-ghost" href="/downloads/desktop/CU-Orbit-Setup.exe">
                                <i class="fa-brands fa-windows" aria-hidden="true"></i> Windows
                            </a>
                            <a class="btn btn-ghost" href="/downloads/desktop/CU-Orbit.dmg">
                                <i class="fa-brands fa-apple" aria-hidden="true"></i> Mac
                            </a>
                            <a class="btn btn-ghost" href="/portal">
                                Continue in Web Portal <span aria-hidden="true">→</span>
                            </a>
                        </div>

                        <div class="proof-line">
                            <div class="mini-faces" aria-hidden="true"><span>AN</span><span>RP</span><span>SK</span><span>LM</span></div>
                            <span>Built for students, faculty, clubs, and research teams at CUTM</span>
                            ${history[0] ? `<span>&middot; Latest: v${history[0].version} (build ${history[0].build_number})</span>` : ''}
                        </div>
                    </div>

                    <div class="product-stage" aria-label="Illustrative Let's Connect workspace preview">
                        <div class="float-note one"><span class="float-icon">#</span> New idea in research-lab</div>
                        <div class="float-note two"><span class="float-icon">✓</span> Field report shared</div>
                        <div class="stage-card">
                            <div class="window">
                                <aside class="app-sidebar" aria-label="Workspace channels">
                                    <div class="traffic"><i></i><i></i><i></i></div>
                                    <div class="workspace-name">CUTM Community <span class="presence"></span></div>
                                    <div class="side-label">Campus</div>
                                    <div class="channel"><span class="hash">#</span><b>announcements</b></div>
                                    <div class="channel active"><span class="hash">#</span><b>research-lab</b></div>
                                    <div class="channel"><span class="hash">#</span><b>student-life</b></div>
                                    <div class="channel"><span class="hash">#</span><b>club-house</b></div>
                                    <div class="side-label">Direct messages</div>
                                    <div class="channel"><span class="dm-dot"></span><b>Ananya</b></div>
                                    <div class="channel"><span class="dm-dot"></span><b>Rishi</b></div>
                                    <div class="channel"><span class="dm-dot"></span><b>Studio team</b></div>
                                </aside>
                                <div class="app-main">
                                    <div class="app-head">
                                        <div><strong># research-lab</strong><small>Ideas, papers, and open questions</small></div>
                                        <div class="head-avatars"><span>AN</span><span>RP</span><span>+8</span></div>
                                    </div>
                                    <div class="message-list">
                                        <div class="msg">
                                            <div class="avatar">AN</div>
                                            <div><div class="msg-meta"><strong>Ananya N.</strong> 10:24</div><p>I mapped the first set of interview themes. The strongest signal is cross-campus mentorship.</p></div>
                                        </div>
                                        <div class="msg">
                                            <div class="avatar">RP</div>
                                            <div><div class="msg-meta"><strong>Rishi P.</strong> 10:31</div><p>Nice. I added the notes from our engineering cohort and tagged the open questions.</p></div>
                                        </div>
                                        <div class="msg">
                                            <div class="avatar">SK</div>
                                            <div><div class="msg-meta"><strong>Sana K.</strong> 10:43</div><p>Let's review this together at 3 PM. I opened a room for the team.</p></div>
                                        </div>
                                    </div>
                                    <div class="composer"><span>Message #research-lab</span><span>＋ &nbsp; @ &nbsp; ◉</span></div>
                                </div>
                                <aside class="thread" aria-label="Message thread preview">
                                    <div class="thread-head"><strong>Thread</strong><button aria-label="Close thread">×</button></div>
                                    <div class="msg"><div class="avatar">AN</div><div><div class="msg-meta"><strong>Ananya</strong></div><p>Should we split the next round by discipline?</p></div></div>
                                    <div class="msg"><div class="avatar">RP</div><div><div class="msg-meta"><strong>Rishi</strong></div><p>Yes—engineering, design, and policy.</p></div></div>
                                    <div class="call-card">
                                        <strong style="font-size:12px">Research sync · live</strong>
                                        <div class="call-grid"><div class="call-person">AN</div><div class="call-person">RP</div><div class="call-person">SK</div><div class="call-person">+3</div></div>
                                        <div class="call-controls"><i></i><i></i><i></i></div>
                                    </div>
                                </aside>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            <div class="trust">
                <div class="shell trust-line">
                    <p>Built around the rhythms of campus life</p>
                    <div class="campuses"><span><i></i>Channels &amp; DMs</span><span><i></i>Voice &amp; video</span><span><i></i>Files &amp; polls</span><span><i></i>Apps &amp; bots</span></div>
                </div>
            </div>

            <!-- FEATURES -->
            <section id="features">
                <div class="shell">
                    <div class="section-head">
                        <p class="text-accent-tok reveal text-xs font-bold uppercase tracking-widest">Everything in one place</p>
                        <h2 class="reveal">Built for how a campus actually talks</h2>
                    </div>
                    <div class="feature-grid">
                        <article class="feature-card reveal"><div class="feature-icon-chip"><i class="fa-solid fa-comments"></i></div><h3>Channels &amp; DMs</h3><p>Public and private channels, one-to-one messages, invite links gated to your campus domains.</p><div class="orbit"></div></article>
                        <article class="feature-card reveal" style="transition-delay:80ms"><div class="feature-icon-chip"><i class="fa-solid fa-plug"></i></div><h3>Apps &amp; integrations</h3><p>A real OAuth platform: install apps, wire up slash commands, let a bot post on your behalf.</p></article>
                        <article class="feature-card reveal" style="transition-delay:120ms"><div class="feature-icon-chip"><i class="fa-solid fa-microphone"></i></div><h3>Voice &amp; files</h3><p>Record a voice note, share photos and documents, snap a photo straight from the camera.</p></article>
                        <article class="feature-card reveal" style="transition-delay:160ms"><div class="feature-icon-chip"><i class="fa-solid fa-square-poll-vertical"></i></div><h3>Polls</h3><p>Ask a question, let a channel vote, watch the results update live for everyone.</p></article>
                        <article class="feature-card reveal" style="transition-delay:200ms"><div class="feature-icon-chip"><i class="fa-solid fa-shield-halved"></i></div><h3>Campus-locked sign-in</h3><p>Google sign-in or a one-time email code, gated to your campus domains — no open registration.</p></article>
                    </div>
                </div>
            </section>

            <!-- APPS & INTEGRATIONS (as numbered steps, same layout language as "how it works") -->
            <section id="apps" class="bg-alt border-tok border-y">
                <div class="shell">
                    <div class="section-head">
                        <p class="text-accent-tok reveal text-xs font-bold uppercase tracking-widest">Apps &amp; Integrations</p>
                        <h2 class="reveal">Let's Connect isn't a closed box</h2>
                        <p class="reveal">A real OAuth 2.0 platform sits underneath — any user can build an app, install it with a proper consent screen, post as their own bot, and respond to slash commands. Built the same way Slack's is, from the ground up for this campus.</p>
                    </div>
                    <div class="mt-12 grid grid-cols-1 gap-6 sm:grid-cols-3">
                        <div class="step-card reveal">
                            <span class="step-num">01</span>
                            <h3>Register your app</h3>
                            <p>Any signed-in user can register an app from <strong class="text-body">Profile &rarr; My apps</strong> — you don't need to be an admin to build one.</p>
                        </div>
                        <div class="step-card reveal" style="transition-delay:80ms">
                            <span class="step-num">02</span>
                            <h3>Get it installed</h3>
                            <p>A workspace admin approves it through a real consent screen, then adds the bot to a channel — same as adding a person.</p>
                        </div>
                        <div class="step-card reveal" style="transition-delay:160ms">
                            <span class="step-num">03</span>
                            <h3>Wire up a slash command</h3>
                            <p>Type <code class="inline">/command</code> anywhere the bot can see, and its webhook replies — publicly to the channel, or privately, just to you.</p>
                        </div>
                    </div>
                </div>
            </section>

            <!-- DEVELOPER GUIDE -->
            <section id="guide">
                <div class="shell" style="max-width:760px;">
                    <div class="section-head">
                        <p class="text-accent-tok reveal text-xs font-bold uppercase tracking-widest">For developers</p>
                        <h2 class="reveal">Building your own app</h2>
                        <p class="reveal">Everything you need to install, post messages, and handle a slash command — with real requests.</p>
                    </div>

                    <div class="space-y-10">
                        <div class="reveal">
                            <h3 class="text-body flex items-center gap-2.5 font-semibold"><span class="step-num" style="font-size:20px; margin:0;">1</span> Register your app</h3>
                            <p class="text-muted-tok mt-1.5 text-sm">Register it from <strong class="text-body">Profile &rarr; My apps</strong>. You get a <code class="inline">client_id</code> and a <code class="inline">client_secret</code> — the secret is shown once, copy it immediately.</p>
                        </div>
                        <div class="reveal">
                            <h3 class="text-body flex items-center gap-2.5 font-semibold"><span class="step-num" style="font-size:20px; margin:0;">2</span> Send an admin to install it</h3>
                            <p class="text-muted-tok mt-1.5 mb-3 text-sm">Link your app's own "Install" button here, then trade the code you get back for tokens:</p>
                            <pre class="code-block">GET https://letsconnect.cutm.ac.in/portal
  ?oauth_client_id=YOUR_CLIENT_ID
  &oauth_redirect_uri=YOUR_REDIRECT_URI
  &oauth_scope=chat:write commands
  &oauth_state=random-string

POST https://letsconnect.cutm.ac.in/oauth/token
{ "grant_type": "authorization_code", "code": "...",
  "redirect_uri": "...", "client_id": "...", "client_secret": "..." }</pre>
                        </div>
                        <div class="reveal">
                            <h3 class="text-body flex items-center gap-2.5 font-semibold"><span class="step-num" style="font-size:20px; margin:0;">3</span> Post as your bot</h3>
                            <p class="text-muted-tok mt-1.5 mb-3 text-sm">Once an admin has added your bot to a channel:</p>
                            <pre class="code-block">POST https://letsconnect.cutm.ac.in/api/app/messages
Authorization: Bearer YOUR_ACCESS_TOKEN

{ "channelId": "...", "text": "hello from your app" }</pre>
                        </div>
                        <div class="reveal">
                            <h3 class="text-body flex items-center gap-2.5 font-semibold"><span class="step-num" style="font-size:20px; margin:0;">4</span> Handle a slash command</h3>
                            <p class="text-muted-tok mt-1.5 mb-3 text-sm">Every webhook call is signed with <code class="inline">X-CU-Orbit-Signature</code> — an HMAC using <code class="inline">SHA-256(your client_secret)</code> as the key. Reply within 3 seconds:</p>
                            <pre class="code-block">// what you receive
{ "command": "/yours", "text": "...", "user_name": "...", "channel_id": "..." }

// what you reply with
{ "text": "here's your answer", "response_type": "in_channel" }
// or, visible only to whoever ran it:
{ "text": "just for you", "response_type": "ephemeral" }</pre>
                        </div>
                    </div>
                </div>
            </section>

            <!-- SHOWCASE -->
            <section class="showcase">
                <div class="shell">
                    <div class="section-head">
                        <h2>One workspace.<br>Every mode of work.</h2>
                        <p>Move from quick updates to deep collaboration without switching context — or losing the people who need to be there.</p>
                    </div>
                    <div class="tabs-wrap">
                        <div class="tabs" role="tablist" aria-label="Product preview">
                            <button class="tab active" role="tab" aria-selected="true" data-panel="chatPanel">Chat</button>
                            <button class="tab" role="tab" aria-selected="false" data-panel="videoPanel">Video rooms</button>
                            <button class="tab" role="tab" aria-selected="false" data-panel="filesPanel">Files</button>
                        </div>
                    </div>
                    <div class="demo-panel chat-demo active" id="chatPanel" role="tabpanel">
                        <aside class="demo-mini-side"><h4>Community space</h4><div class="mini-row"></div><div class="mini-row active"></div><div class="mini-row"></div><div class="mini-row"></div><div class="mini-row"></div></aside>
                        <div class="demo-feed"><h3># sustainability-challenge</h3><div class="demo-post"><div class="avatar">MI</div><div class="lines"><b>Mira · Design program</b><i></i><i></i></div></div><div class="demo-post"><div class="avatar" style="background:#ffd179">AR</div><div class="lines"><b>Arjun · Environmental science</b><i></i><i></i></div></div><div class="demo-post"><div class="avatar" style="background:#ffb3a4">LE</div><div class="lines"><b>Leena · Community partner</b><i></i><i></i></div></div></div>
                    </div>
                    <div class="demo-panel video-demo" id="videoPanel" role="tabpanel"><div class="video-tile"><span>MI</span><small>Mira</small></div><div class="video-tile"><span>AR</span><small>Arjun</small></div><div class="video-tile"><span>LE</span><small>Leena</small></div><div class="video-tile"><span>+4</span><small>Working group</small></div></div>
                    <div class="demo-panel files-demo" id="filesPanel" role="tabpanel"><div class="files-top"><div><strong>Shared project files</strong><br><small>Everything attached to #sustainability-challenge</small></div><span>12 items</span></div><div class="file-grid"><div class="doc"><div class="doc-icon">PDF</div><b>Research brief</b><small>Updated today</small></div><div class="doc"><div class="doc-icon" style="background:#fff0d1;color:#9a6a12">DOC</div><b>Interview notes</b><small>Edited by Mira</small></div><div class="doc"><div class="doc-icon" style="background:#ffe2dc;color:#b64f3b">PPT</div><b>Concept review</b><small>8 comments</small></div></div></div>
                </div>
            </section>

            <!-- VOICES -->
            <section class="voices">
                <div class="shell">
                    <div class="section-head">
                        <h2>A better rhythm for academic communities.</h2>
                        <p>Illustrative voices from the people Let's Connect is designed to serve.</p>
                    </div>
                    <div class="quote-grid">
                        <article class="quote reveal"><blockquote>"The conversation doesn't disappear when the class ends. Ideas keep moving, and everyone can find their way back in."</blockquote><div class="quote-person"><div class="avatar">ST</div><div><b>Student team lead</b><span>Interdisciplinary project group</span></div></div></article>
                        <article class="quote reveal" style="transition-delay:80ms"><blockquote>"Threads give us room to go deep without turning the main channel into a wall of text."</blockquote><div class="quote-person"><div class="avatar" style="background:#ffd179">FA</div><div><b>Faculty collaborator</b><span>Cross-campus research lab</span></div></div></article>
                        <article class="quote reveal" style="transition-delay:160ms"><blockquote>"New members can understand what happened before they arrived. That changes how quickly a club can grow."</blockquote><div class="quote-person"><div class="avatar" style="background:#ffb6a8">CL</div><div><b>Club coordinator</b><span>Student community</span></div></div></article>
                    </div>
                </div>
            </section>

            <!-- DOWNLOAD / CTA -->
            <section id="download">
                <div class="shell">
                    <div class="cta-box reveal">
                        <h2>Give every campus conversation a place to go next.</h2>
                        <div style="display:flex; gap:12px; justify-content:center; flex-wrap:wrap;">
                            <a class="btn btn-shine" style="background:#fff;color:#142f35;" href="/?download=true"><i class="fa-brands fa-android" aria-hidden="true"></i> Android</a>
                            <a class="btn btn-shine" style="background:#fff;color:#142f35;" href="/downloads/desktop/CU-Orbit-Setup.exe"><i class="fa-brands fa-windows" aria-hidden="true"></i> Windows</a>
                            <a class="btn btn-shine" style="background:#fff;color:#142f35;" href="/downloads/desktop/CU-Orbit.dmg"><i class="fa-brands fa-apple" aria-hidden="true"></i> Mac</a>
                        </div>
                    </div>
                </div>
            </section>

            <footer class="site-footer">
                <div class="shell">
                    <div class="footer-grid">
                        <div class="footer-intro"><div class="pulse-mark" aria-hidden="true"><span></span><span></span><span></span></div><p>Real-time messaging, channels, and an app platform — built for the people learning, teaching, researching, and building across Centurion University.</p></div>
                        <div class="footer-col"><h3>Product</h3><a href="#features">Features</a><a href="#apps">Apps &amp; integrations</a><a href="#guide">Developer guide</a></div>
                        <div class="footer-col"><h3>Get started</h3><a href="/?download=true">Android APK</a><a href="/downloads/desktop/CU-Orbit-Setup.exe">Windows app</a><a href="/downloads/desktop/CU-Orbit.dmg">Mac app</a><a href="/portal">Web portal</a></div>
                        <div class="footer-col"><h3>Campus</h3><a href="/portal">Sign in</a><a href="#apps">Register an app</a></div>
                    </div>
                    <div class="footer-bottom"><span>&copy; 2026 Let's Connect</span><span>Built for Centurion University.</span></div>
                </div>
            </footer>

            <script>
                function lcToggleTheme() {
                    var root = document.documentElement;
                    var dark = root.classList.toggle('dark');
                    try { localStorage.setItem('lc-theme', dark ? 'dark' : 'light'); } catch (e) {}
                }
                (function () {
                    var tabs = document.querySelectorAll('.tab');
                    var panels = document.querySelectorAll('.demo-panel');
                    tabs.forEach(function (tab) {
                        tab.addEventListener('click', function () {
                            tabs.forEach(function (item) { item.classList.remove('active'); item.setAttribute('aria-selected', 'false'); });
                            panels.forEach(function (panel) { panel.classList.remove('active'); });
                            tab.classList.add('active');
                            tab.setAttribute('aria-selected', 'true');
                            document.getElementById(tab.getAttribute('data-panel')).classList.add('active');
                        });
                    });
                })();
                (function () {
                    var els = document.querySelectorAll('.reveal');
                    if (!('IntersectionObserver' in window) || !els.length) {
                        els.forEach(function (el) { el.classList.add('in-view'); });
                        return;
                    }
                    var io = new IntersectionObserver(function (entries) {
                        entries.forEach(function (entry) {
                            if (entry.isIntersecting) { entry.target.classList.add('in-view'); io.unobserve(entry.target); }
                        });
                    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
                    els.forEach(function (el) { io.observe(el); });
                })();
            </script>

        </body>
        </html>
    `);
});

// Add a route to register new releases (used by Gradle automation)
// APK filenames only. Anything else — path separators, traversal, unexpected
// extensions — is rejected before it can reach a filesystem call.
const SAFE_APK = /^[A-Za-z0-9._-]+\.apk$/;
const isSafeApkName = (n) => typeof n === 'string' && SAFE_APK.test(n) && !n.includes('..') && path.basename(n) === n;

/**
 * Called by the Gradle publish task, not by a signed-in user, so it takes a
 * machine credential rather than a session.
 *
 * Previously unauthenticated, and its filename was concatenated into a path
 * that the public landing page then serves via res.download — so anyone could
 * register "../../../../etc/passwd" and read it back over HTTP. Both halves are
 * closed here: the credential, and the filename shape.
 */
app.post('/api/system/register-release', async (req, res) => {
    const expected = process.env.RELEASE_TOKEN;
    if (!expected) {
        console.error('[release] RELEASE_TOKEN is not set — refusing to register releases.');
        return res.status(503).json({ error: 'not_configured' });
    }
    const supplied = req.get('x-release-token') || '';
    // Constant-time compare; lengths are padded so a mismatch does not leak size.
    const a = Buffer.from(String(supplied).padEnd(64).slice(0, 64));
    const b = Buffer.from(String(expected).padEnd(64).slice(0, 64));
    if (!crypto.timingSafeEqual(a, b)) {
        console.warn('[release] rejected registration with bad token from', clientIp(req));
        logSecurityEvent('invalid_release_token', req);
        return res.status(401).json({ error: 'unauthorized' });
    }

    try {
        const { version, build_number, filename } = req.body;
        if (!isSafeApkName(filename)) {
            return res.status(400).json({ error: 'bad_request', message: 'filename must be a plain .apk name' });
        }
        if (!version || !Number.isInteger(build_number)) {
            return res.status(400).json({ error: 'bad_request', message: 'version and integer build_number required' });
        }
        const release = await Release.create({ version, build_number, filename });
        res.json({ success: true, release });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// Web Portal — the React client built from web/ into public/app. Falls back to
// the legacy portal if the app has not been built yet, so a missing build
// degrades instead of 404ing.
const APP_INDEX = path.join(__dirname, 'public', 'app', 'index.html');
const LEGACY_INDEX = path.join(__dirname, 'public', 'index.html');
app.get('/portal', (req, res) => {
    res.sendFile(fs.existsSync(APP_INDEX) ? APP_INDEX : LEGACY_INDEX);
});

// Channel invite links (also the target of the mobile app's cuorbit.app/join/*
// deep link / app link). A plain browser click lands here and gets bounced
// into the portal with the code preserved as a query param — the web app
// picks it up from there and calls POST /api/channels/join-by-link itself,
// since joining requires an authenticated session this route doesn't have.
app.get('/join/:code', (req, res) => {
    res.redirect(`/portal?join=${encodeURIComponent(req.params.code)}`);
});

// --- ROUTES ---

// AUTH

/**
 * SSO exchange — the only way in.
 *
 * CampusOne mints a short-lived handoff token for the signed-in user; we verify
 * it, project that person into our Users table, and hand back an Orbit session
 * token. The handoff token is never stored and is good for one exchange.
 */
/**
 * Health probe. Documented in the README long before it existed — its absence
 * is part of why an 88-restart crash loop went unnoticed.
 *
 * `ready` means the schema is actually usable, not merely that the process is
 * listening: on a fresh database the server accepts connections seconds before
 * sync() finishes creating tables, and callers need to distinguish those.
 */
app.get('/api/health', async (req, res) => {
    const out = { status: 'ok', version: packageJson.version, uptime_s: Math.round(process.uptime()), db: 'down', ready: false };
    try {
        await sequelize.authenticate();
        out.db = 'up';
        await Channel.findOne({ attributes: ['id'], limit: 1 });
        out.ready = true;
    } catch (e) {
        out.status = out.db === 'up' ? 'degraded' : 'error';
        out.detail = e.message;
    }
    res.status(out.ready ? 200 : 503).json(out);
});

const ROLES = ['student', 'faculty', 'admin', 'examcell', 'coordinator'];

/**
 * Refresh last_seen_at on API activity.
 *
 * Throttled in memory to one write per user per minute — without that, a client
 * polling every 3 seconds would issue an UPDATE per poll per user. Fire and
 * forget: presence must never delay or fail a request.
 */
const lastSeenWrites = new Map();
const LAST_SEEN_THROTTLE_MS = 60_000;

function touchLastSeen(userId) {
    if (!userId) return;
    const now = Date.now();
    const previous = lastSeenWrites.get(userId) || 0;
    if (now - previous < LAST_SEEN_THROTTLE_MS) return;
    lastSeenWrites.set(userId, now);

    if (lastSeenWrites.size > 5000) {
        for (const [id, at] of lastSeenWrites) if (now - at > LAST_SEEN_THROTTLE_MS * 5) lastSeenWrites.delete(id);
    }

    User.update({ last_seen_at: new Date(now), presence: 'online' }, { where: { id: userId } })
        .catch(() => { /* presence is best-effort */ });
}

// requireAuth runs per route, so this is a hook rather than middleware —
// middleware placed here would run before req.user exists.
auth.setOnAuthenticated(touchLastSeen);

// "Deactivate/reactivate members" — a deactivated account's session token is
// otherwise still cryptographically valid, so the block has to happen here.
// Also refreshes req.user.role from the live row, so a role change in the
// Admin Panel takes effect on the promoted/demoted person's very next
// request instead of waiting for their token to expire.
auth.setActiveCheck(async (userId) => {
    const user = await User.findByPk(userId, { attributes: ['is_active', 'role', 'is_superadmin'] });
    if (!user) return { active: true }; // missing row: let requireAuth's own logic decide, not this hook
    return { active: user.is_active !== false, role: user.role, is_superadmin: !!user.is_superadmin };
});

/** Helper for the audit trail — never let logging break the action it's recording. */
async function logAudit(actor, action, targetType, targetId, detail) {
    try {
        await AuditLog.create({
            actor_id: actor.id,
            actor_name: actor.name || actor.email || actor.id,
            action, target_type: targetType, target_id: targetId, detail,
        });
    } catch (e) { console.error('[audit-log]', e.message); }
}

/** Real client IP — trust-proxy above already strips nginx's own address off req.ip. */
function clientIp(req) {
    return (req.ip || '').replace(/^::ffff:/, '');   // normalize IPv4-mapped-IPv6
}

function geoLabel(ip) {
    try {
        const hit = ip && geoip.lookup(ip);
        if (!hit) return null;
        return [hit.city, hit.country].filter(Boolean).join(', ') || null;
    } catch { return null; }
}

/** Best-effort — a logging failure must never break the request that triggered it. */
async function logSecurityEvent(type, req, detail) {
    try {
        const ip = clientIp(req);
        await SecurityEvent.create({ type, ip, location: geoLabel(ip), detail: detail || null });
    } catch (e) { console.error('[security-event]', e.message); }
}

/**
 * Latest published build, for the in-app update check.
 *
 * Public: the landing page and the app both ask before anyone is signed in, and
 * it exposes nothing beyond what the download page already shows.
 */
app.get('/api/system/latest-version', async (req, res) => {
    try {
        const latest = await Release.findOne({ order: [['build_number', 'DESC']] });
        if (!latest) return res.json({ available: false });

        // Only advertise a build whose file is actually here, or the app will
        // prompt for an update it cannot download.
        const name = isSafeApkName(latest.filename) ? latest.filename : 'cu_orbit.apk';
        const onDisk = fs.existsSync(path.join(__dirname, 'downloads', name))
            ? name
            : (fs.existsSync(path.join(__dirname, 'downloads', 'cu_orbit.apk')) ? 'cu_orbit.apk' : null);
        if (!onDisk) return res.json({ available: false });

        res.json({
            available: true,
            version: latest.version,
            build_number: latest.build_number,
            download_url: `/downloads/${onDisk}`,
            released_at: latest.release_date,
        });
    } catch (e) {
        // The app treats a failure as "no update", so this must not be fatal.
        res.json({ available: false });
    }
});

// Serve APKs directly so the app can download without going through the
// landing page's HTML.
app.use('/downloads', express.static(path.join(__dirname, 'downloads')));

// Windows/Mac installers + electron-updater's own feed files (latest.yml,
// latest-mac.yml) — see desktop/README.md for how a new release lands here.
// Same plain static-folder approach as the APK above; electron-updater
// fetches these feed files itself, no API endpoint needed.
app.use('/downloads/desktop', express.static(path.join(__dirname, 'downloads-desktop')));

// --- PEOPLE DIRECTORY (CampusOne-backed) ---

/**
 * Search people.
 *
 * CampusOne resolves the name/role/department for a match, but only people
 * who have actually signed in to CU Orbit are returned — the campus roster
 * is not a contact list. Someone who has never opened Orbit stays invisible
 * here even if CampusOne knows them.
 */
app.get('/api/directory/search', auth.requireAuth, async (req, res) => {
    try {
        if (!isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'The campus directory is available to faculty accounts only.', results: [] });
        }
        const term = String(req.query.q || '').trim().toLowerCase();
        const me = (req.user.email || '').toLowerCase();

        const people = await campus.searchDirectory(term, 40);
        const emails = people.map((p) => (p.email || '').toLowerCase()).filter(Boolean);

        // One query for whatever the directory returned, rather than per row.
        const known = emails.length
            ? await User.findAll({ where: { campus_email: { [Op.in]: emails } } })
            : [];
        const byEmail = new Map(known.map((u) => [(u.campus_email || '').toLowerCase(), u]));

        const results = [];
        for (const p of people) {
            const key = (p.email || '').toLowerCase();
            if (!key || key === me) continue;
            const u = byEmail.get(key);
            if (!u) continue;   // never signed in to Orbit — not a contact
            if (u.role === 'student') continue;   // students aren't part of the application anymore
            results.push({
                // Identity and profile: from CampusOne.
                email: p.email,
                name: p.name,
                role: p.role,
                department: p.department || null,
                school: p.school || null,
                cohort: p.cohort || null,
                campus: p.campus || null,
                regno: p.regno || null,
                is_hod: p.is_hod || false,
                // Messaging state: from CU Orbit, when they have used it.
                id: u ? u.id : null,
                avatarUrl: u ? u.avatarUrl : null,
                presence: u ? u.presence : null,
                last_seen_at: u ? u.last_seen_at : null,
                in_orbit: Boolean(u),
            });
        }

        res.json({
            results,
            directory_available: campus.configured(),
        });
    } catch (e) {
        console.error('[DIRECTORY-SEARCH]', e.message);
        res.status(500).json({ error: 'server_error', results: [] });
    }
});

/** Full details for one person, by Orbit id or campus email. */
app.get('/api/directory/person', auth.requireAuth, async (req, res) => {
    try {
        if (!isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'The campus directory is available to faculty accounts only.' });
        }
        const { id, email } = req.query;
        let user = null;
        if (id) user = await User.findByPk(String(id));
        else if (email) user = await User.findOne({ where: { campus_email: String(email).toLowerCase() } });
        if (!user && !email) return res.status(404).json({ error: 'not_found' });

        const key = (user?.campus_email || email || '').toLowerCase();
        const entry = key
            ? (await campus.searchDirectory(key, 5)).find((p) => (p.email || '').toLowerCase() === key) || null
            : null;
        const isBlockedByMe = user && user.id !== req.user.id
            ? !!(await Block.findOne({ where: { blocker_id: req.user.id, blocked_id: user.id } }))
            : false;

        res.json({
            person: {
                is_blocked_by_me: isBlockedByMe,
                email: key || null,
                // CampusOne is authoritative for who someone is; the Orbit row
                // is only a fallback for accounts predating the directory link.
                name: entry?.name || user?.name || null,
                role: entry?.role || user?.role || 'student',
                cohort: entry?.cohort || user?.cohort || null,
                campus: entry?.campus || user?.campus || null,
                department: entry?.department || null,
                school: entry?.school || null,
                regno: entry?.regno || null,
                is_hod: entry?.is_hod || false,
                // App state, which only CU Orbit knows.
                id: user?.id || null,
                avatarUrl: user?.avatarUrl || null,
                presence: user?.presence || null,
                last_seen_at: user?.last_seen_at || null,
                bio: user?.bio || null,
                status_text: user?.status_text || null,
                in_orbit: Boolean(user),
            },
        });
    } catch (e) {
        console.error('[DIRECTORY-PERSON]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/**
 * Open a DM with someone found in the directory search above. Only reaches
 * people who already have an Orbit account — directory search itself no
 * longer surfaces anyone else, so this just resolves the row it returned.
 */
/**
 * "Message someone by email" — checks our own Users table only, never
 * CampusOne, so this is open to any signed-in user (not faculty-gated like
 * the CampusOne directory search below): finding out whether a campus email
 * already has a Let's Connect account isn't privileged information the way
 * the full campus roster is. A never-signed-in placeholder row (bulk-add,
 * promote-by-email) doesn't count as "a member" here either — last_seen_at
 * is only set by real activity.
 */
app.post('/api/directory/dm', auth.requireAuth, async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        if (!email) return res.status(400).json({ error: 'bad_request', message: 'email required' });
        if (!isCampusEmail(email)) {
            return res.status(400).json({ error: 'bad_request', message: 'Enter a campus email address' });
        }
        if (email === (req.user.email || '').toLowerCase()) {
            return res.status(400).json({ error: 'bad_request', message: 'Cannot message yourself' });
        }

        const user = await User.findOne({ where: { campus_email: email, last_seen_at: { [Op.ne]: null } } });
        if (!user) return res.status(404).json({ error: 'not_found', message: "That person isn't on Let's Connect yet." });

        res.json({ dm_id: [req.user.id, user.id].sort().join('_'), user });
    } catch (e) {
        console.error('[DIRECTORY-DM]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/**
 * Mark a conversation read up to now.
 *
 * Records a MessageRead row per message for group read counts, and flips
 * Message.status for DMs so the sender's ticks turn blue. Idempotent.
 */
app.post('/api/conversations/:containerId/read', auth.requireAuth, async (req, res) => {
    try {
        const containerId = req.params.containerId;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }

        const unread = await Message.findAll({
            where: {
                [Op.or]: [{ channelId: containerId }, { dm_id: containerId }],
                senderId: { [Op.ne]: req.user.id },
            },
            attributes: ['id'],
            limit: 500,          // a very old conversation is caught up over a few calls
            order: [['timestamp', 'DESC']],
        });
        if (!unread.length) return res.json({ success: true, marked: 0 });

        const rows = unread.map((m) => ({
            message_id: m.id, container_id: containerId, user_id: req.user.id, read_at: new Date(),
        }));
        // ignoreDuplicates so re-reading a conversation is a no-op rather than an error.
        await MessageRead.bulkCreate(rows, { ignoreDuplicates: true });

        const isDm = containerId.includes('_');
        if (isDm) {
            await Message.update(
                { status: 'read' },
                { where: { dm_id: containerId, senderId: { [Op.ne]: req.user.id }, status: { [Op.ne]: 'read' } } }
            );
        } else {
            // In a channel, "read" once every other member has read it.
            const memberCount = await ChannelMember.count({ where: { channelId: containerId } });
            for (const m of unread) {
                const reads = await MessageRead.count({ where: { message_id: m.id } });
                if (memberCount > 1 && reads >= memberCount - 1) {
                    await Message.update({ status: 'read' }, { where: { id: m.id } });
                }
            }
        }

        realtime.toContainer(containerId, 'read', {
            container_id: containerId,
            reader_id: req.user.id,
            read_at: new Date().toISOString(),
        });
        realtime.toUser(req.user.id, 'unread-changed', { container_id: containerId });

        res.json({ success: true, marked: rows.length });
    } catch (e) {
        console.error('[MARK-READ]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Who has read a message — the "seen by" list on a group message. */
app.get('/api/messages/:id/reads', auth.requireAuth, async (req, res) => {
    try {
        const msg = await Message.findByPk(req.params.id);
        if (!msg) return res.status(404).json({ error: 'not_found' });

        const containerId = msg.channelId || msg.dm_id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }

        const reads = await MessageRead.findAll({ where: { message_id: msg.id }, order: [['read_at', 'ASC']] });
        const ids = reads.map((r) => r.user_id);
        const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'name', 'avatarUrl'] }) : [];
        const byId = new Map(users.map((u) => [u.id, u]));

        // Total possible readers, so the client can show "3 of 7".
        const audience = containerId.includes('_')
            ? 1
            : Math.max(await ChannelMember.count({ where: { channelId: containerId } }) - 1, 0);

        res.json({
            read_count: reads.length,
            audience,
            readers: reads.map((r) => ({
                id: r.user_id,
                name: byId.get(r.user_id)?.name || 'Unknown',
                avatarUrl: byId.get(r.user_id)?.avatarUrl || null,
                read_at: r.read_at,
            })),
        });
    } catch (e) {
        res.status(500).json({ error: 'server_error' });
    }
});

/**
 * Messages in a container that this user has not read.
 *
 * Message.status is one value for the whole message, so it cannot answer "have
 * *I* read this" in a group — it only flips once everyone has. Unread is
 * therefore derived from MessageReads, which holds a row per reader.
 */
function unreadWhere(userId, containerFilter) {
    return {
        ...containerFilter,
        senderId: { [Op.ne]: userId },
        id: {
            [Op.notIn]: sequelize.literal(
                `(SELECT message_id FROM MessageReads WHERE user_id = ${sequelize.escape(userId)})`
            ),
        },
    };
}

/** Shared by GET /api/unread (the CampusOne menu badge) and the email
 *  digest sweep below — one source of truth for "how much is unread". */
async function getUnreadTotal(userId) {
    const memberships = await ChannelMember.findAll({ where: { userId } });
    const channelIds = memberships.map((m) => m.channelId);

    const channelUnread = channelIds.length
        ? await Message.count({ where: unreadWhere(userId, { channelId: { [Op.in]: channelIds } }) })
        : 0;

    // DM rooms are "<uuid>_<uuid>", so ours are the ones containing our id.
    const dmUnread = await Message.count({
        where: unreadWhere(userId, { dm_id: { [Op.like]: `%${userId}%` } }),
    });

    return { total: channelUnread + dmUnread, channels: channelUnread, dms: dmUnread };
}

/** Unread total for the signed-in user — drives the CampusOne menu badge. */
app.get('/api/unread', auth.requireAuth, async (req, res) => {
    try {
        res.json(await getUnreadTotal(req.user.id));
    } catch (e) {
        // Returning zero silently made a broken query look like "nothing unread".
        console.error('[UNREAD]', e.message, e.parent?.sqlMessage || '');
        res.status(500).json({ error: 'server_error', message: e.message, total: 0 });
    }
});

/**
 * Admins oversee every group. Deliberately narrow: this grants visibility of
 * channels only. Direct messages stay private to their two participants no
 * matter what role the caller holds.
 */
const isGroupAdmin = (user) => user?.role === 'admin';
// A superadmin is an admin (gets every isGroupAdmin-gated capability
// automatically, everywhere that check already exists) plus one extra
// power: managing who else is an admin/superadmin. A flag on top of the
// existing role rather than a new role value, specifically so every
// isGroupAdmin() check already in this file keeps working unchanged for
// a superadmin — only the admin-roster actions need this stricter check.
const isSuperAdmin = (user) => isGroupAdmin(user) && !!user?.is_superadmin;
// Fixed ids seeded by migration 042 — built-in bots, not per-installation
// Apps-platform bots, so there's exactly one of each ever, no lookup needed.
const BIRTHDAY_BOT_ID = '10000000-0000-4000-8000-000000000001';
const EVENT_BOT_ID = '10000000-0000-4000-8000-000000000002';
/** A built-in bot only shows up in a channel's member list / avatar-tap
 *  profile once it's actually posted there — same "never present until
 *  added" idea as the Apps platform's explicit per-channel add, just
 *  automatic since there's no admin install step for a built-in bot. */
async function ensureBotMembership(channelId, botId) {
    await ChannelMember.findOrCreate({ where: { channelId, userId: botId }, defaults: { role: 'member' } });
}
// Matches real Slack: building/configuring an app doesn't need workspace-admin
// rights (anyone can be a developer) — only installing it into the actual
// workspace (POST /api/oauth/authorize) and workspace-wide moderation
// (suspend, revoke installations) stay admin-only.
const canManageApp = (user, app_) => isGroupAdmin(user) || app_?.owner_user_id === user?.id;

// --- Apps platform auth helpers ---
//
// client_id/client_secret and access/refresh tokens are all generated
// high-entropy random strings, not human-chosen passwords, so a plain
// SHA-256 hash at rest is the right tool here (matches how GitHub/Stripe
// hash API keys) — a slow password-hash (bcrypt/scrypt) exists to defend
// low-entropy human secrets against brute-forcing, which doesn't apply to
// a 256-bit random token.
const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

/**
 * Express middleware — populates req.app_ (never req.user, so "human vs.
 * app" is unmistakable downstream) or rejects with 401. Deliberately not
 * layered onto auth.requireAuth: an app token is a fundamentally different
 * credential (workspace/installation-scoped, not a person's session), and
 * every existing /api/* handler already assumes req.user.id is a real
 * signed-in person across dozens of permission checks — mixing the two
 * credential types into those same handlers risks a scope check being
 * accidentally satisfied by a role check, or vice versa. App-token routes
 * live under the separate /api/app/* namespace instead.
 */
async function requireAppToken(req, res, next) {
    const h = req.get('authorization') || '';
    const token = h.startsWith('Bearer ') ? h.slice(7).trim() : null;
    if (!token) return res.status(401).json({ error: 'unauthorized', message: 'Missing bearer token' });
    try {
        const hash = sha256Hex(token);
        const row = await AppToken.findOne({ where: { access_token_hash: hash } });
        if (!row || row.revoked_at || row.expires_at < new Date()) {
            return res.status(401).json({ error: 'unauthorized', message: 'Invalid or expired app token' });
        }
        const installation = await AppInstallation.findByPk(row.installation_id);
        if (!installation || installation.status !== 'active') {
            return res.status(401).json({ error: 'unauthorized', message: 'App installation is not active' });
        }
        const app = await App.findByPk(row.app_id);
        if (!app) return res.status(401).json({ error: 'unauthorized' });
        req.app_ = { id: app.id, name: app.name, installationId: installation.id, scopes: row.scopes || [], botUserId: installation.bot_user_id };
        next();
    } catch (e) {
        console.error('[APP-TOKEN]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
}

/** Route guard for a specific OAuth scope. Use after requireAppToken. */
function requireScope(...scopes) {
    return (req, res, next) => {
        if (!req.app_) return res.status(401).json({ error: 'unauthorized' });
        if (!scopes.every((s) => req.app_.scopes.includes(s))) {
            return res.status(403).json({ error: 'forbidden', message: `Requires scope: ${scopes.join(', ')}` });
        }
        next();
    };
}

/**
 * Campus-specific proxy for "can create/manage channels": CUTM's email
 * convention is that student addresses start with a roll number (digits)
 * and staff addresses start with a name (letters). Also doubles as the
 * full list of domains allowed to sign in / join channels at all (see
 * isCampusEmail below) — cutm.ac.in/cutmap.ac.in plus the affiliated-group
 * domains (Gram Tarang, GT Tech, FTL, Centurion University's main domain).
 */
const FACULTY_EMAIL_DOMAINS = [
    'cutm.ac.in', 'cutmap.ac.in',
    'ftl.org.in', 'gramtarang.org.in', 'gramtarang.org', 'thegttech.com', 'centurionuniv.edu.in',
];
function isFacultyEmail(email) {
    if (!email) return false;
    const [local, domain] = String(email).toLowerCase().split('@');
    if (!local || !domain) return false;
    if (!FACULTY_EMAIL_DOMAINS.includes(domain)) return false;
    return /^[a-z]/.test(local);
}

/** Anyone on either campus domain, student or faculty — the bar for joining
 * a channel via invite link, as opposed to isFacultyEmail's bar for
 * creating/managing one. */
function isCampusEmail(email) {
    if (!email) return false;
    const domain = String(email).toLowerCase().split('@')[1];
    return FACULTY_EMAIL_DOMAINS.includes(domain);
}

// Student sign-in is turned off: isCampusEmail alone lets anyone on an
// allowed domain in (student or staff); this is the extra bar every real
// sign-in route checks on top of it. Deliberately separate from
// isFacultyEmail/isCampusEmail — those stay what they already meant
// elsewhere (gating specific features), this is sign-in's own policy.
const STUDENTS_BLOCKED = true;
function isStudentEmail(email) {
    return isCampusEmail(email) && !isFacultyEmail(email);
}

/** A channel is visible to its members, or to a global CampusOne admin
 * overseeing the workspace — no one else, even with the exact id. */
async function canViewChannel(userId, channelId, user) {
    if (isGroupAdmin(user)) return true;
    const channel = await Channel.findByPk(channelId, { attributes: ['is_active'] });
    if (channel && channel.is_active === false) return false;
    return !!(await ChannelMember.findOne({ where: { channelId, userId } }));
}

/**
 * Clients should not have to know the workspace UUID to ask for "my stuff", so
 * 'default' (and anything unrecognised) resolves to the first workspace.
 */
async function resolveWorkspaceId(given) {
    if (given && given !== 'default' && given !== 'me') {
        const exact = await Workspace.findByPk(given).catch(() => null);
        if (exact) return exact.id;
    }
    const existing = await Workspace.findOne({ where: { slug: 'cu-orbit' } })
        || await Workspace.findOne({ order: [['createdAt', 'ASC']] });
    if (existing) return existing.id;

    // The boot seed creates this, but /api/health reports ready as soon as the
    // tables exist — before the seed finishes. Rather than depend on that
    // ordering, create it on demand.
    const [ws] = await Workspace.findOrCreate({
        where: { slug: 'cu-orbit' },
        defaults: { name: "Let's Connect", slug: 'cu-orbit' },
    });
    return ws.id;
}

/**
 * May this user read/write the given container?
 * A container id is either a channel UUID or a DM room id ("uuidA_uuidB").
 */
async function canAccessContainer(userId, containerId, user = null) {
    if (!containerId) return false;
    // A DM room is addressed by its two participants and is never accessible to
    // anyone else, admins included.
    if (containerId.includes('_')) return containerId.split('_').includes(userId);
    const channel = await Channel.findByPk(containerId, { attributes: ['is_active'] });
    if (channel && channel.is_active === false && !isGroupAdmin(user)) return false;
    if (isGroupAdmin(user)) return true;
    return !!(await ChannelMember.findOne({ where: { channelId: containerId, userId } }));
}

/**
 * Shared by both sign-in methods: find the Orbit account for a verified
 * campus email, or provision one. Role is derived from CUTM's own email
 * convention (see isFacultyEmail) since neither Google nor an OTP proves
 * anything beyond "this person controls this mailbox" — the institution's
 * own naming convention is what actually says student vs. staff here.
 */
async function findOrCreateOrbitUser(campusEmail, displayName) {
    const email = String(campusEmail).toLowerCase();
    let user = await User.findOne({ where: { campus_email: email } });
    if (!user) user = await User.findOne({ where: { email } });

    if (user) {
        user.campus_email = email;
        if (displayName && !user.name) user.name = displayName;
        await user.save();
    } else {
        const role = isFacultyEmail(email) ? 'faculty' : 'student';
        const base = (displayName || email.split('@')[0]).toLowerCase().replace(/\s+/g, '_');
        user = await User.create({
            campus_email: email,
            email,
            name: displayName || email.split('@')[0],
            role,
            handle: `${base}_${crypto.randomBytes(2).toString('hex')}`,
        });
    }

    // Everyone lands in #general.
    const gen = await Channel.findOne({ where: { name: 'general' } });
    if (gen) {
        await ChannelMember.findOrCreate({
            where: { channelId: gen.id, userId: user.id },
            defaults: { channelId: gen.id, userId: user.id, role: 'member' },
        });
    }
    return user;
}

/**
 * Verifies a Google OAuth2 access token — the counterpart to verifyIdToken
 * for the web sign-in flow below, which had to move off the ID-token/button
 * API entirely: that API has no documented way to force Google's account
 * chooser (no equivalent of prompt=select_account), so it was silently
 * completing sign-in with whichever Google account was already active in
 * the browser. accounts.oauth2.initTokenClient does support prompt, at the
 * cost of handing us an access token instead of a signed ID token — which
 * carries no verifiable signature of its own, so unlike verifyIdToken this
 * needs two real network calls to Google: one to confirm the token is both
 * valid and was actually issued for our own client_id (tokeninfo doesn't
 * return profile fields), and one to fetch the profile it authorizes.
 */
async function verifyGoogleAccessToken(accessToken) {
    const infoResp = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
    if (!infoResp.ok) throw new Error('Invalid or expired access token');
    const info = await infoResp.json();
    if (info.aud !== GOOGLE_WEB_CLIENT_ID) throw new Error('Token was not issued for this app');

    const profileResp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!profileResp.ok) throw new Error('Could not read Google profile');
    return profileResp.json(); // { email, email_verified, name, ... } — same shape as an ID token payload
}

/**
 * Exchanges the mobile app's OAuth authorization code for an ID token —
 * run here instead of on the phone. The app used to call Google's token
 * endpoint (oauth2.googleapis.com/token) directly from the device, which
 * is a raw HTTPS POST over whatever network the phone happens to be on;
 * some phones/campus wifi/carriers could reach our own server fine but
 * not that specific Google endpoint, surfacing as an intermittent, very
 * device-dependent "network error" right at the last step of sign-in.
 * Our server's outbound connectivity to Google is far more consistent, so
 * only the browser-based authorization step (opening Google's own sign-in
 * page) still happens on-device; this one HTTPS call moves here.
 *
 * The Android OAuth client is a public client (PKCE, no client secret),
 * so this needs nothing beyond what the phone already generated.
 */
app.post('/api/auth/google/exchange', async (req, res) => {
    try {
        const { code, codeVerifier, redirectUri } = req.body;
        if (!code || !codeVerifier || !redirectUri) {
            return res.status(400).json({ error: 'bad_request', message: 'code, codeVerifier, and redirectUri are required' });
        }
        if (!GOOGLE_ANDROID_CLIENT_ID) {
            return res.status(503).json({ error: 'not_configured', message: 'GOOGLE_ANDROID_CLIENT_ID is not set' });
        }
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        let resp;
        try {
            resp = await fetch('https://oauth2.googleapis.com/token', {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: GOOGLE_ANDROID_CLIENT_ID,
                    code,
                    code_verifier: codeVerifier,
                    redirect_uri: redirectUri,
                    grant_type: 'authorization_code',
                }),
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timeout);
        }
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok || !data.id_token) {
            console.error('[google-exchange] failed', resp.status, data.error || data);
            return res.status(502).json({ error: 'exchange_failed', message: data.error_description || 'Google rejected the sign-in code.' });
        }
        res.json({ idToken: data.id_token });
    } catch (e) {
        console.error('[google-exchange]', e.message, e.cause || '');
        res.status(500).json({ error: 'server_error', message: 'Could not reach Google — please try again.' });
    }
});

/**
 * Sign in with Google. Mobile still hands us a signed ID token (native
 * AuthSession flow, verified locally against Google's cached public keys —
 * see verifyIdToken below). Web hands us an OAuth2 access token instead
 * (see verifyGoogleAccessToken above) — the only way to get Google's real
 * account-chooser behavior in a browser.
 */
app.post('/api/auth/google', async (req, res) => {
    try {
        const { idToken, accessToken } = req.body;
        if (!idToken && !accessToken) return res.status(400).json({ error: 'bad_request', message: 'idToken or accessToken required' });

        const audience = [GOOGLE_WEB_CLIENT_ID, GOOGLE_ANDROID_CLIENT_ID].filter(Boolean);
        if (!audience.length) {
            console.error('[google-signin] GOOGLE_WEB_CLIENT_ID / GOOGLE_ANDROID_CLIENT_ID not set');
            return res.status(503).json({ error: 'not_configured' });
        }

        let payload;
        try {
            if (idToken) {
                const ticket = await googleClient.verifyIdToken({ idToken, audience });
                payload = ticket.getPayload();
            } else {
                payload = await verifyGoogleAccessToken(accessToken);
            }
        } catch (e) {
            logSecurityEvent('invalid_google_token', req, e.message);
            return res.status(401).json({ error: 'invalid_token', message: e.message });
        }

        if (!payload?.email) return res.status(401).json({ error: 'invalid_token', message: 'No email in token' });
        if (!payload.email_verified) {
            return res.status(403).json({ error: 'forbidden', message: 'Google email is not verified' });
        }
        const email = payload.email.toLowerCase();
        if (!isCampusEmail(email)) {
            logSecurityEvent('non_campus_login_attempt', req, email);
            return res.status(403).json({ error: 'forbidden', message: 'Sign in with your CUTM campus Google account' });
        }
        if (STUDENTS_BLOCKED && isStudentEmail(email)) {
            logSecurityEvent('student_login_blocked', req, email);
            return res.status(403).json({ error: 'forbidden', message: "Student sign-in isn't available right now." });
        }

        const user = await findOrCreateOrbitUser(email, payload.name);

        if (user.twofa_enabled) {
            await sendTwoFactorCode(user.campus_email || user.email);
            return res.json({ twofa_required: true, twofa_token: auth.issuePendingTwoFactorToken(user) });
        }

        return sendSession(req, res, user);
    } catch (e) {
        console.error('[google-signin] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_ATTEMPTS = 5;

/** Request a one-time code by email — the passwordless sign-in path. */
app.post('/api/auth/otp/request', async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        if (!email) return res.status(400).json({ error: 'bad_request', message: 'email required' });
        if (!isCampusEmail(email)) {
            logSecurityEvent('non_campus_login_attempt', req, email);
            return res.status(403).json({ error: 'forbidden', message: 'Use your CUTM campus email address' });
        }
        if (STUDENTS_BLOCKED && isStudentEmail(email)) {
            logSecurityEvent('student_login_blocked', req, email);
            return res.status(403).json({ error: 'forbidden', message: "Student sign-in isn't available right now." });
        }
        if (!mailer) {
            console.error('[otp] SMTP is not configured — cannot send codes');
            return res.status(503).json({ error: 'not_configured' });
        }

        const existing = await EmailOtp.findByPk(email);
        if (existing && Date.now() - new Date(existing.last_sent_at).getTime() < OTP_RESEND_COOLDOWN_MS) {
            return res.status(429).json({ error: 'rate_limited', message: 'Wait a moment before requesting another code' });
        }

        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const code_hash = crypto.createHash('sha256').update(code).digest('hex');
        await EmailOtp.upsert({
            email, code_hash, attempts: 0,
            expires_at: new Date(Date.now() + OTP_TTL_MS),
            last_sent_at: new Date(),
        });

        // The code is already valid and stored — respond now rather than
        // making the sign-in screen sit on Gmail's round-trip. If the send
        // itself fails, the user just hits "resend" after the cooldown.
        res.json({ success: true });

        mailer.sendMail({
            from: process.env.SMTP_FROM || process.env.SMTP_USER,
            to: email,
            subject: `${code} is your Let's Connect sign-in code`,
            text: `Your Let's Connect sign-in code is ${code}. It expires in 10 minutes. If you didn't request this, you can ignore this email.`,
        }).catch((e) => console.error('[otp-request] send failed:', e.message));
    } catch (e) {
        console.error('[otp-request] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Verify a one-time code and sign in. */
app.post('/api/auth/otp/verify', async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        const code = String(req.body.code || '').trim();
        if (!email || !code) return res.status(400).json({ error: 'bad_request', message: 'email and code required' });
        // Belt-and-suspenders — otp/request already refuses to send a
        // student a code at all, but a code issued before this policy
        // shipped should not still work.
        if (STUDENTS_BLOCKED && isStudentEmail(email)) {
            logSecurityEvent('student_login_blocked', req, email);
            return res.status(403).json({ error: 'forbidden', message: "Student sign-in isn't available right now." });
        }

        const record = await EmailOtp.findByPk(email);
        if (!record) return res.status(401).json({ error: 'invalid_code', message: 'Request a new code' });
        if (new Date(record.expires_at).getTime() < Date.now()) {
            await record.destroy();
            return res.status(401).json({ error: 'expired', message: 'That code expired — request a new one' });
        }
        if (record.attempts >= OTP_MAX_ATTEMPTS) {
            await record.destroy();
            logSecurityEvent('otp_lockout', req, email);
            return res.status(429).json({ error: 'too_many_attempts', message: 'Too many wrong tries — request a new code' });
        }

        const code_hash = crypto.createHash('sha256').update(code).digest('hex');
        // Constant-time compare so response timing cannot narrow down the code.
        const a = Buffer.from(code_hash);
        const b = Buffer.from(record.code_hash);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            record.attempts += 1;
            await record.save();
            logSecurityEvent('invalid_otp', req, email);
            return res.status(401).json({ error: 'invalid_code', message: 'Wrong code' });
        }

        await record.destroy();
        const user = await findOrCreateOrbitUser(email, null);
        return sendSession(req, res, user);
    } catch (e) {
        console.error('[otp-verify] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

const TWOFA_TTL_MS = 10 * 60 * 1000;
const TWOFA_RESEND_COOLDOWN_MS = 45 * 1000;
const TWOFA_MAX_ATTEMPTS = 5;

/** Generates, stores, and emails a fresh 2FA code — shared by the sign-in
 *  step and the enrollment step below. Throws if SMTP isn't configured or
 *  the resend cooldown hasn't elapsed, same shape as the OTP-request route. */
async function sendTwoFactorCode(email) {
    if (!mailer) throw Object.assign(new Error('not_configured'), { code: 'not_configured' });
    const existing = await TwoFactorCode.findByPk(email);
    if (existing && Date.now() - new Date(existing.last_sent_at).getTime() < TWOFA_RESEND_COOLDOWN_MS) {
        throw Object.assign(new Error('rate_limited'), { code: 'rate_limited' });
    }
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const code_hash = crypto.createHash('sha256').update(code).digest('hex');
    await TwoFactorCode.upsert({ email, code_hash, attempts: 0, expires_at: new Date(Date.now() + TWOFA_TTL_MS), last_sent_at: new Date() });
    await mailer.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: `${code} is your Let's Connect security code`,
        text: `Your Let's Connect two-factor code is ${code}. It expires in 10 minutes. If you didn't request this, someone may have your Google sign-in — consider changing your Google password.`,
    });
}

/** Checks a submitted code against the stored TwoFactorCode row, consuming
 *  attempts on failure and the row itself on success — same constant-time-
 *  compare/lockout shape as /api/auth/otp/verify. Returns true/throws with
 *  a {code, message} shaped error the callers below turn into a response. */
async function checkTwoFactorCode(email, code) {
    const record = await TwoFactorCode.findByPk(email);
    if (!record) throw Object.assign(new Error('Request a new code'), { code: 'invalid_code' });
    if (new Date(record.expires_at).getTime() < Date.now()) {
        await record.destroy();
        throw Object.assign(new Error('That code expired — request a new one'), { code: 'expired' });
    }
    if (record.attempts >= TWOFA_MAX_ATTEMPTS) {
        await record.destroy();
        throw Object.assign(new Error('Too many wrong tries — request a new code'), { code: 'too_many_attempts' });
    }
    const code_hash = crypto.createHash('sha256').update(code).digest('hex');
    const a = Buffer.from(code_hash);
    const b = Buffer.from(record.code_hash);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        record.attempts += 1;
        await record.save();
        throw Object.assign(new Error('Wrong code'), { code: 'invalid_code' });
    }
    await record.destroy();
}

/** Step 2 of Google sign-in when the account has 2FA enabled — exchanges
 *  the short-lived pending token + emailed code for the real session. */
app.post('/api/auth/2fa/verify', async (req, res) => {
    try {
        const { twofa_token, code } = req.body;
        if (!twofa_token || !code) return res.status(400).json({ error: 'bad_request', message: 'twofa_token and code required' });
        let claims;
        try {
            claims = auth.verifyPendingTwoFactorToken(twofa_token);
        } catch (e) {
            return res.status(401).json({ error: 'invalid_token', message: 'That sign-in attempt has expired — start over' });
        }
        const user = await User.findByPk(claims.sub);
        if (!user) return res.status(401).json({ error: 'invalid_token' });

        try {
            await checkTwoFactorCode(user.campus_email || user.email, String(code).trim());
        } catch (e) {
            logSecurityEvent('invalid_2fa_code', req, user.id);
            return res.status(401).json({ error: e.code || 'invalid_code', message: e.message });
        }

        return sendSession(req, res, user);
    } catch (e) {
        console.error('[2fa-verify] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Resends the sign-in-step 2FA code without restarting the Google flow. */
app.post('/api/auth/2fa/resend', async (req, res) => {
    try {
        const { twofa_token } = req.body;
        if (!twofa_token) return res.status(400).json({ error: 'bad_request', message: 'twofa_token required' });
        let claims;
        try {
            claims = auth.verifyPendingTwoFactorToken(twofa_token);
        } catch (e) {
            return res.status(401).json({ error: 'invalid_token', message: 'That sign-in attempt has expired — start over' });
        }
        const user = await User.findByPk(claims.sub);
        if (!user) return res.status(401).json({ error: 'invalid_token' });
        await sendTwoFactorCode(user.campus_email || user.email);
        res.json({ success: true });
    } catch (e) {
        if (e.code === 'rate_limited') return res.status(429).json({ error: 'rate_limited', message: 'Wait a moment before requesting another code' });
        if (e.code === 'not_configured') return res.status(503).json({ error: 'not_configured' });
        console.error('[2fa-resend] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Enrollment step 1 — send a confirmation code to the signed-in user's own
 *  email before actually turning 2FA on (proves they can still receive it,
 *  same reasoning as verifying an email address before trusting it). */
app.post('/api/auth/2fa/enable/start', auth.requireAuth, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'not_found' });
        if (user.twofa_enabled) return res.json({ success: true, already_enabled: true });
        await sendTwoFactorCode(user.campus_email || user.email);
        res.json({ success: true });
    } catch (e) {
        if (e.code === 'rate_limited') return res.status(429).json({ error: 'rate_limited', message: 'Wait a moment before requesting another code' });
        if (e.code === 'not_configured') return res.status(503).json({ error: 'not_configured' });
        console.error('[2fa-enable-start] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Enrollment step 2 — confirm the code, actually flip twofa_enabled on. */
app.post('/api/auth/2fa/enable/confirm', auth.requireAuth, async (req, res) => {
    try {
        const { code } = req.body;
        if (!code) return res.status(400).json({ error: 'bad_request', message: 'code required' });
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'not_found' });
        try {
            await checkTwoFactorCode(user.campus_email || user.email, String(code).trim());
        } catch (e) {
            return res.status(401).json({ error: e.code || 'invalid_code', message: e.message });
        }
        user.twofa_enabled = true;
        await user.save();
        await logAudit(req.user, '2fa.enabled', 'user', user.id, user.name);
        res.json({ success: true, user });
    } catch (e) {
        console.error('[2fa-enable-confirm] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Disabling only requires an active session, not a fresh code — matches
 *  common practice for "turn it back off" once you're already signed in. */
app.post('/api/auth/2fa/disable', auth.requireAuth, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'not_found' });
        user.twofa_enabled = false;
        await user.save();
        await logAudit(req.user, '2fa.disabled', 'user', user.id, user.name);
        res.json({ success: true, user });
    } catch (e) {
        console.error('[2fa-disable] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Who am I — cheap way for clients to validate a stored session. */
app.get('/api/auth/me', auth.requireAuth, async (req, res) => {
    const user = await User.findByPk(req.user.id);
    if (!user) return res.status(404).json({ error: 'not_found' });
    res.json({ user });
});

/**
 * Legacy passwordless auth. Returns any user for a posted phone number — no
 * credential of any kind — so it is off unless explicitly enabled. The Android
 * client still depends on it; keep ALLOW_LEGACY_AUTH=true only until that app
 * ships SSO, and never on an internet-facing deployment.
 */
const legacyAuthEnabled = process.env.ALLOW_LEGACY_AUTH === 'true';
const legacyAuthGate = (req, res, next) => {
    if (legacyAuthEnabled) return next();
    res.status(410).json({
        error: 'endpoint_retired',
        message: 'Passwordless login is disabled. Sign in through CampusOne (POST /api/auth/sso).',
    });
};

app.post('/api/auth/login', legacyAuthGate, async (req, res) => {
    try {
        const { email, phone } = req.body;
        let user;
        if (email) {
            user = await User.findOne({ where: { email: email } });
        } else if (phone) {
            const normalized = normalizePhone(phone);
            user = await User.findAll().then(users => users.find(u => normalizePhone(u.phone) === normalized));
        }

        if (user) {
            const gen = await Channel.findOne({ where: { name: 'general' } });
            if (gen) {
                await ChannelMember.findOrCreate({
                    where: { channelId: gen.id, userId: user.id },
                    defaults: { channelId: gen.id, userId: user.id, role: 'member' }
                });
            }
        }
        res.json({ success: true, isNewUser: !user, user });
    } catch (e) { res.status(500).json(e); }
});

app.post('/api/auth/register', legacyAuthGate, async (req, res) => {
    try {
        const { name, phone, email, avatarUrl, bio } = req.body;
        const handle = name.toLowerCase().replace(/\s+/g, '_') + '_' + phone.slice(-4);
        let user = await User.findOne({ where: { [Op.or]: [{ email }, { phone }] } });
        if (user) {
            user.name = name;
            user.phone = phone;
            user.avatarUrl = avatarUrl || user.avatarUrl;
            user.bio = bio || user.bio;
            await user.save();
        } else {
            user = await User.create({ name, phone, email, avatarUrl, bio, handle });
        }
        const gen = await Channel.findOne({ where: { name: 'general' } });
        if (gen) {
            await ChannelMember.create({ channelId: gen.id, userId: phone, role: 'member' });
            await gen.increment('member_count');
        }
        res.json({ success: true, user });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});

// HOME FEED
app.get('/api/home/:userId/:workspaceId', auth.requireAuth, async (req, res) => {
    try {
        // :userId is ignored — kept only so existing clients keep working. The
        // session decides whose home this is, otherwise any signed-in user could
        // read another user's channel list by editing the path.
        const userId = req.user.id;
        const workspaceId = await resolveWorkspaceId(req.params.workspaceId);
        const memberships = await ChannelMember.findAll({ where: { userId: userId } });
        const channelIds = memberships.map(m => m.channelId);

        // Everyone, including superadmins, only sees channels they're actually
        // a member of — membership is what makes a channel visible, not role.
        // A superadmin's broader powers (deactivate, delete, oversee) operate
        // on a channel by id via the admin routes and don't require it to
        // show up here first. Deactivated channels the admin *is* a member of
        // still show (greyed out on the client) since they're the ones who
        // can reactivate it; a deactivated channel they're not in stays fully
        // hidden either way.
        const channels = isGroupAdmin(req.user)
            ? await Channel.findAll({ where: { workspace_id: workspaceId, id: { [Op.in]: channelIds } } })
            : await Channel.findAll({ where: { workspace_id: workspaceId, id: { [Op.in]: channelIds }, is_active: true } });

        const memberOf = new Set(channelIds);
        const channelsData = await Promise.all(channels.map(async (ch) => {
            const pref = await ConversationPref.findOne({ where: { userId, containerId: ch.id } });
            if (pref && pref.isHidden) return null;
            const lastMsg = await Message.findOne({ where: { channelId: ch.id }, order: [['timestamp', 'DESC']] });
            const unreadCount = await Message.count({ where: unreadWhere(userId, { channelId: ch.id }) });
            const hasUnreadMention = await Mention.count({ where: { mentioned_user_id: userId, source_channel_id: ch.id, is_read: false } }) > 0;
            return {
                ...ch.get({ plain: true }),
                is_member: memberOf.has(ch.id),
                is_muted: pref ? isConversationMuted(pref) : !!ch.is_muted,
                is_pinned: pref ? pref.isPinned : false,
                section: pref ? pref.section : null,
                last_message_preview: lastMsg ? {
                    sender_id: lastMsg.senderId,
                    sender_name: lastMsg.senderName,
                    text: lastMsg.body || "",
                    sent_at: lastMsg.timestamp,
                    type: lastMsg.type,
                    sender_is_self: lastMsg.senderId === userId
                } : null,
                unread_count: unreadCount,
                has_unread_mention: hasUnreadMention
            };
        }));
        // Only actual conversations — not one row per every account that has
        // ever signed in to Orbit. Previously this scanned the entire Users
        // table and ran 4 queries per row regardless of whether the two of you
        // had ever exchanged a message, which was both the main source of home
        // feed slowness at any real user count and the reason a DM entry
        // (with a stranger's name and "not on Orbit" tag) showed up for
        // literally everyone who had ever signed in. dm_id is
        // `[a, b].sort().join('_')` — UUIDs never contain '_', so a LIKE on
        // either end of that pair reliably finds only my own conversations.
        const myDmMessages = await Message.findAll({
            where: { dm_id: { [Op.or]: [{ [Op.like]: `${userId}\\_%` }, { [Op.like]: `%\\_${userId}` }] } },
            order: [['timestamp', 'DESC']],
        });
        const dmIdToLastMsg = new Map();
        for (const m of myDmMessages) {
            if (!dmIdToLastMsg.has(m.dm_id)) dmIdToLastMsg.set(m.dm_id, m);
        }
        const otherIds = [...dmIdToLastMsg.keys()].map((dmId) => dmId.split('_').find((id) => id !== userId)).filter(Boolean);
        const otherUsers = otherIds.length ? await User.findAll({ where: { id: { [Op.in]: otherIds } } }) : [];
        const otherById = new Map(otherUsers.map((u) => [u.id, u]));

        const dms = await Promise.all([...dmIdToLastMsg.entries()].map(async ([dmId, lastMsg]) => {
            const otherId = dmId.split('_').find((id) => id !== userId);
            const u = otherById.get(otherId);
            if (!u) return null;   // the other account was removed
            const pref = await ConversationPref.findOne({ where: { userId, containerId: dmId } });
            if (pref && pref.isHidden && lastMsg.timestamp < pref.updatedAt) return null;
            const hasUnreadMention = await Mention.count({ where: { mentioned_user_id: userId, source_channel_id: dmId, is_read: false } }) > 0;
            return {
                id: dmId,
                other_user_id: u.id,
                other_user_name: u.name,
                other_user_avatar_url: u.avatarUrl,
                presence: u.presence,
                is_pinned: pref ? pref.isPinned : false,
                is_muted: pref ? isConversationMuted(pref) : false,
                unread_count: await Message.count({ where: unreadWhere(userId, { dm_id: dmId }) }),
                has_unread_mention: hasUnreadMention,
                last_message_preview: {
                    sender_is_self: lastMsg.senderId === userId,
                    text: lastMsg.body || "",
                    sent_at: lastMsg.timestamp,
                    type: lastMsg.type
                }
            };
        }));
        // Pinned conversations float to the top, but within each group (pinned
        // or not) the one with the most recent message comes first — previously
        // this only sorted by is_pinned, so a channel with a brand-new message
        // never actually moved up the list.
        const byRecency = (a, b) => {
            const pinDiff = b.is_pinned - a.is_pinned;
            if (pinDiff !== 0) return pinDiff;
            return (b.last_message_preview?.sent_at || 0) - (a.last_message_preview?.sent_at || 0);
        };
        res.json({
            channels: channelsData.filter(c => c !== null).sort(byRecency),
            dms: dms.filter(d => d !== null).sort(byRecency)
        });
    } catch (e) {
        console.error('[HOME-FEED-ERROR]', e);
        res.status(500).json({ channels: [], dms: [] });
    }
});

app.get('/api/home/quick-access/:userId', auth.requireAuth, async (req, res) => {
    try {
        const userId = req.user.id;   // :userId ignored — see /api/home/:userId
        const mentions = await Mention.count({ where: { mentioned_user_id: userId, is_read: false } });
        res.json({ threads: 0, mentions, drafts: 0 });
    } catch (e) {
        res.json({ threads: 0, mentions: 0, drafts: 0 });
    }
});

/** This user's own pref row for one conversation — currently just the
 *  wallpaper, since pin/mute state already rides along on the home feed
 *  and don't need a per-chat fetch the way "what should this chat screen
 *  look like right now" does. */
app.get('/api/conversations/:id/prefs', auth.requireAuth, async (req, res) => {
    try {
        const pref = await ConversationPref.findOne({ where: { userId: req.user.id, containerId: req.params.id } });
        res.json({ wallpaper: pref?.wallpaper || null });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// PREFS
app.post('/api/conversations/:id/prefs', auth.requireAuth, async (req, res) => {
    try {
        const { action, value, duration_minutes } = req.body;
        const userId = req.user.id;      // preferences are per-user and personal
        const containerId = req.params.id;
        const isTrue = (value === 'true' || value === true);
        const [pref] = await ConversationPref.findOrCreate({
            where: { userId, containerId },
            defaults: { userId, containerId, isPinned: false, isMuted: false, isHidden: false }
        });
        if (action === 'pin') pref.isPinned = isTrue;
        if (action === 'mute') {
            pref.isMuted = isTrue;
            // "Mute for 1h/8h" (mobile's duration picker) vs. plain indefinite
            // mute (web's toggle, and mobile's "until I turn it back on") —
            // a positive duration sets an auto-expiring mute, anything else
            // (including unmuting) clears any expiry that was pending.
            pref.mutedUntil = (isTrue && Number(duration_minutes) > 0)
                ? new Date(Date.now() + Number(duration_minutes) * 60000)
                : null;
        }
        if (action === 'hide') pref.isHidden = isTrue;
        if (action === 'delete' && isTrue) pref.isHidden = true;
        if (action === 'wallpaper') pref.wallpaper = value || null;
        if (action === 'section') pref.section = (value && String(value).trim().slice(0, 60)) || null;
        await pref.save();
        res.json({ success: true, pref });
    } catch (e) {
        console.error('[PREF-ERROR]', e);
        res.status(500).json(e);
    }
});

/** Global "pause all notifications" — separate from per-conversation mute.
 *  minutes <= 0 clears it immediately; otherwise pauses push delivery
 *  (not in-app badges/realtime, which still update normally) until then. */
app.post('/api/users/me/dnd', auth.requireAuth, async (req, res) => {
    try {
        const minutes = Number(req.body.minutes) || 0;
        const dnd_until = minutes > 0 ? new Date(Date.now() + minutes * 60000) : null;
        await User.update({ dnd_until }, { where: { id: req.user.id } });
        res.json({ success: true, dnd_until });
    } catch (e) {
        res.status(500).json({ error: 'server_error' });
    }
});

// MESSAGES
// Bounded to the most recent history rather than the whole conversation —
// an active channel's full history could be thousands of rows, all of which
// used to be fetched (and re-fetched on every 3s poll) on every open. Pass
// ?before=<timestamp> to page further back.
// Was 200 — safe to shrink now that both clients actually paginate with
// ?before= on scroll-up (they never did before, so a huge first page was
// the only way to see any real history). A smaller first page means less
// to fetch/serialize/render before a channel feels open.
const MESSAGE_PAGE_SIZE = 50;
app.get('/api/messages/:containerId', auth.requireAuth, async (req, res) => {
    try {
        const { containerId } = req.params;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden', message: 'Not a participant in this conversation' });
        }
        const before = req.query.before ? Number(req.query.before) : null;
        const where = { [Op.or]: [{ channelId: containerId }, { dm_id: containerId }], deleted_at: null };
        if (before) where.timestamp = { [Op.lt]: before };
        // "Delete for me" — hidden only from the requester's own view, so this
        // has to be per-request, not baked into the shared `deleted_at` filter.
        const hidden = await HiddenMessage.findAll({ where: { user_id: req.user.id }, attributes: ['message_id'] });
        if (hidden.length) where.id = { [Op.notIn]: hidden.map((h) => h.message_id) };
        const messages = (await Message.findAll({
            where,
            order: [['timestamp', 'DESC']],
            limit: MESSAGE_PAGE_SIZE,
            include: [{
                model: Mention,
                as: 'mentions',
                include: [{ model: User, as: 'user', attributes: ['id', 'name', 'handle'] }]
            }]
        })).reverse();
        const starred = new Set(
            (await StarredMessage.findAll({
                where: { user_id: req.user.id, message_id: { [Op.in]: messages.map((m) => m.id) } },
                attributes: ['message_id'],
            })).map((s) => s.message_id)
        );
        const pollIds = messages.filter((m) => m.type === 'poll' && m.poll_id).map((m) => m.poll_id);
        const polls = pollIds.length ? await Poll.findAll({ where: { id: { [Op.in]: pollIds } } }) : [];
        const pollSummaries = new Map();
        for (const poll of polls) pollSummaries.set(poll.id, await pollSummary(poll, req.user.id));
        const eventIds = messages.filter((m) => m.type === 'event' && m.event_id).map((m) => m.event_id);
        const events = eventIds.length ? await Event.findAll({ where: { id: { [Op.in]: eventIds } } }) : [];
        const eventSummaries = new Map();
        for (const ev of events) eventSummaries.set(ev.id, await eventSummary(ev, req.user.id));
        res.json(await Promise.all(messages.map((m) => serializeMessage(m, req.user.id, { starred, pollSummaries, eventSummaries }))));
    } catch (e) {
        console.error(e);
        res.json([]);
    }
});

/**
 * The wire shape every message list (channel/DM history, thread detail)
 * sends to clients — camelCase Sequelize columns become the snake_case
 * shape MessageBubble/the Message type expect on both web and mobile.
 * Pulled out so a second endpoint (thread detail) can't silently drift from
 * this one by hand-rolling its own mapping.
 */
async function serializeMessage(m, viewerId, { starred, pollSummaries, eventSummaries } = {}) {
    const isStarred = starred
        ? starred.has(m.id)
        : !!(await StarredMessage.findOne({ where: { user_id: viewerId, message_id: m.id } }));
    let poll;
    if (m.type === 'poll' && m.poll_id) {
        poll = pollSummaries?.get(m.poll_id);
        if (poll === undefined) {
            const row = await Poll.findByPk(m.poll_id);
            poll = row ? await pollSummary(row, viewerId) : null;
        }
    }
    let event;
    if (m.type === 'event' && m.event_id) {
        event = eventSummaries?.get(m.event_id);
        if (event === undefined) {
            const row = await Event.findByPk(m.event_id);
            event = row ? await eventSummary(row, viewerId) : null;
        }
    }
    const mentions = m.mentions ?? await Mention.findAll({ where: { message_id: m.id }, include: [{ model: User, as: 'user', attributes: ['id', 'name', 'handle'] }] });
    return {
        id: m.id,
        channel_id: m.channelId,
        dm_id: m.dm_id,
        sender_id: m.senderId,
        sender_name: m.senderName,
        sender_avatar_url: m.senderAvatarUrl,
        text: m.body,
        sent_at: m.timestamp,
        type: m.type,
        is_starred: isStarred,
        attachments: m.attachments || [],
        reactions: m.reactions || [],
        status: m.status,
        is_pinned: m.is_pinned,
        edited_at: m.edited_at,
        reply_to: m.reply_to,
        forwarded_from: m.forwarded_from,
        thread_reply_count: m.thread_reply_count || 0,
        poll: m.type === 'poll' ? (poll || null) : undefined,
        event: m.type === 'event' ? (event || null) : undefined,
        enriched_mentions: (mentions || []).map((mn) => ({
            user_id: mn.user ? mn.user.id : '',
            display_name: mn.user ? mn.user.name : '',
            phone: mn.mentioned_user_id,
        })),
    };
}

/**
 * Message-content search, scoped to conversations the caller can actually
 * read — the same channel-membership + DM-participant rule as everywhere
 * else, so this can never surface a message from a container the user
 * couldn't open directly.
 */
/** Pulls Slack-style from:/in:/before:/after: tokens out of a search query,
 *  leaving the plain text behind — "from:priya standup" finds "standup"
 *  sent by Priya, not the literal string "from:priya standup". */
function parseSearchQuery(raw) {
    const filters = { from: null, in: null, before: null, after: null };
    const text = raw
        .replace(/\b(from|in|before|after):("[^"]+"|\S+)/gi, (_, key, val) => {
            filters[key.toLowerCase()] = val.replace(/^"|"$/g, '');
            return '';
        })
        .trim()
        .replace(/\s+/g, ' ');
    return { text, filters };
}

app.get('/api/search', auth.requireAuth, async (req, res) => {
    try {
        const raw = String(req.query.q || '').trim();
        const { text, filters } = parseSearchQuery(raw);
        const hasFilter = filters.from || filters.in || filters.before || filters.after;
        if (text.length < 2 && !hasFilter) return res.json({ messages: [] });

        const userId = req.user.id;
        // Optional: scope to one already-open conversation ("search in this chat").
        const scopeContainerId = req.query.container_id ? String(req.query.container_id) : null;
        const beforeCursor = req.query.before ? Number(req.query.before) : null;   // pagination, not the before: filter
        const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);

        const memberships = await ChannelMember.findAll({ where: { userId } });
        const channelIds = memberships.map((m) => m.channelId);
        let allChannelIds = isGroupAdmin(req.user)
            ? (await Channel.findAll({ attributes: ['id'] })).map((c) => c.id)
            : channelIds;

        // in:general — narrow to channels whose name matches, and (since a
        // named channel can't be a DM) drop the DM branch of the OR below.
        if (filters.in) {
            const matched = await Channel.findAll({ where: { name: { [Op.like]: `%${filters.in}%` } }, attributes: ['id'] });
            const matchedIds = new Set(matched.map((c) => c.id));
            allChannelIds = allChannelIds.filter((id) => matchedIds.has(id));
        }

        const where = {
            body: { [Op.like]: `%${text}%` },
            deleted_at: null,
            [Op.or]: filters.in
                ? [{ channelId: { [Op.in]: allChannelIds } }]
                : [
                    { channelId: { [Op.in]: allChannelIds } },
                    { dm_id: { [Op.like]: `%${userId}%` } },
                ],
        };
        if (filters.from) where.senderName = { [Op.like]: `%${filters.from}%` };
        if (scopeContainerId) {
            where[Op.and] = scopeContainerId.includes('_')
                ? { dm_id: scopeContainerId }
                : { channelId: scopeContainerId };
        }
        // Op.lt/Op.gte are Symbol keys — Object.keys() can't see them, so
        // track presence with a plain boolean instead of relying on that.
        const timestampBounds = {};
        let hasTimestampBound = false;
        if (beforeCursor) { timestampBounds[Op.lt] = beforeCursor; hasTimestampBound = true; }
        if (filters.after) {
            const d = new Date(filters.after);
            if (!isNaN(d)) { timestampBounds[Op.gte] = d.getTime(); hasTimestampBound = true; }
        }
        if (filters.before) {
            const d = new Date(filters.before);
            if (!isNaN(d)) { timestampBounds[Op.lt] = Math.min(timestampBounds[Op.lt] ?? Infinity, d.getTime()); hasTimestampBound = true; }
        }
        if (hasTimestampBound) where.timestamp = timestampBounds;

        // Fetch one extra row past the page size purely to know whether a
        // next page exists, without a separate COUNT query.
        const messages = await Message.findAll({
            where,
            order: [['timestamp', 'DESC']],
            limit: limit + 1,
        });

        // The DM half of the OR above is a coarse pre-filter (dm_id contains
        // the id as a substring); confirm the caller is actually one of the
        // two participants before it goes back over the wire.
        const filtered = messages.filter(
            (m) => !m.dm_id || m.dm_id.split('_').includes(userId)
        );
        const hasMore = filtered.length > limit;
        const page = filtered.slice(0, limit);

        const dmOtherIds = [...new Set(page.filter((m) => m.dm_id).map((m) => m.dm_id.split('_').find((id) => id !== userId)).filter(Boolean))];
        const channelResultIds = [...new Set(page.filter((m) => m.channelId).map((m) => m.channelId))];
        const [dmOtherUsers, channelRows] = await Promise.all([
            dmOtherIds.length ? User.findAll({ where: { id: { [Op.in]: dmOtherIds } }, attributes: ['id', 'name'] }) : [],
            channelResultIds.length ? Channel.findAll({ where: { id: { [Op.in]: channelResultIds } }, attributes: ['id', 'name'] }) : [],
        ]);
        const nameByUserId = new Map(dmOtherUsers.map((u) => [u.id, u.name]));
        const nameByChannelId = new Map(channelRows.map((c) => [c.id, c.name]));

        res.json({
            messages: page.map((m) => {
                const isDm = !!m.dm_id;
                const otherId = isDm ? m.dm_id.split('_').find((id) => id !== userId) : null;
                return {
                    id: m.id,
                    container_id: m.channelId || m.dm_id,
                    container_name: isDm ? (nameByUserId.get(otherId) || null) : (nameByChannelId.get(m.channelId) || null),
                    is_dm: isDm,
                    sender_name: m.senderName,
                    text: m.body,
                    sent_at: m.timestamp,
                    type: m.type,
                };
            }),
            has_more: hasMore,
            next_before: hasMore ? Number(page[page.length - 1].timestamp) : null,
        });
    } catch (e) {
        console.error('[SEARCH-ERROR]', e);
        res.status(500).json({ messages: [] });
    }
});

/**
 * Creates a message, resolves mentions, and broadcasts it — the body shared
 * by the human send path (POST /api/messages) and the app/bot send path
 * (POST /api/app/messages, slash-command responses). Callers own their own
 * membership/permission checks first; this only does the create-and-notify
 * work common to both.
 */
async function createMessage({ senderId, senderName, senderAvatarUrl, body, channelId, type, mediaUrl, mediaName, mediaMimeType, replyToId, forwardedFromName, enrichedMentions, actionsBlock }) {
    // Snapshotted server-side (not trusted from the client) so a reply
    // preview can't be spoofed to show text the quoted message never had.
    let reply_to = null;
    let parent_message_id = null;
    if (replyToId) {
        const original = await Message.findByPk(replyToId);
        if (original) {
            reply_to = { id: original.id, sender_name: original.senderName, text: original.body };
            // Replying to a reply still belongs to the same thread as its
            // root — one flat thread per root message, matching Slack
            // rather than fragmenting into a chain of sub-threads.
            parent_message_id = original.parent_message_id || original.id;
        }
    }
    // An app's message can carry an interactive "actions" block (buttons)
    // alongside/instead of ordinary media — the two are mutually exclusive
    // in practice (a bot posts either a file or a button row), so one slot.
    const attachments = mediaUrl
        ? [{ type: type, url: mediaUrl, name: mediaName, mimeType: mediaMimeType }]
        : (actionsBlock ? [actionsBlock] : []);
    const msg = await Message.create({
        senderId, senderName, body, channelId, type: type || 'text',
        senderAvatarUrl, dm_id: (channelId && channelId.includes('_')) ? channelId : null,
        attachments,
        reply_to, parent_message_id,
        forwarded_from: forwardedFromName ? { sender_name: forwardedFromName } : null,
    });
    if (parent_message_id) {
        await Message.increment('thread_reply_count', { where: { id: parent_message_id } });
    }
    // Mentions are keyed on User.id. This block previously ran entirely on
    // phone numbers — comparing normalized UUIDs, and looking up members by
    // phone with a UUID — so no mention resolved once identity moved.
    // Who should see a badge update: channel members, or the DM partner.
    const recipientIds = channelId && channelId.includes('_')
        ? channelId.split('_')
        : (await ChannelMember.findAll({ where: { channelId } })).map((m) => m.userId);

    const mentionedIds = new Set();
    if (enrichedMentions && Array.isArray(enrichedMentions)) {
        for (const mData of enrichedMentions) {
            const id = mData.user_id || mData.userId;
            if (id && id !== senderId) mentionedIds.add(id);
        }
    }
    // "@mention entire channel (@channel)" / "@mention all online members
    // (@here)" — @here has no separate presence-filtered meaning here
    // (nothing tracks "online in this channel" today), so it broadcasts
    // the same as @channel/@all/@everyone rather than silently doing less
    // than the name promises.
    const BROADCAST_MENTIONS = ['@all', '@everyone', '@channel', '@here'];
    if (body && BROADCAST_MENTIONS.some((tag) => body.toLowerCase().includes(tag))) {
        const members = await ChannelMember.findAll({ where: { channelId: channelId } });
        for (const member of members) {
            if (member.userId !== senderId) mentionedIds.add(member.userId);
        }
    }
    if (mentionedIds.size === 0 && body && body.includes('@')) {
        const members = await ChannelMember.findAll({ where: { channelId } });
        const ids = members.map((m) => m.userId).filter((id) => id !== senderId);
        const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } } }) : [];
        const text = body.toLowerCase();
        for (const user of users) {
            if (user.name && text.includes(`@${user.name.toLowerCase()}`)) mentionedIds.add(user.id);
            else if (user.handle && text.includes(`@${user.handle.toLowerCase()}`)) mentionedIds.add(user.id);
        }
    }
    for (const uid of mentionedIds) {
        await Mention.findOrCreate({
            where: { message_id: msg.id, mentioned_user_id: uid },
            defaults: { source_channel_id: channelId, is_read: false }
        });
        const user = await User.findByPk(uid);
        if (!user) continue;
        if (user.is_bot) {
            notifyAppMention(user, { message: msg, mentioningUser: { id: senderId, name: senderName }, channelId });
        } else {
            routeMentionNotification(user, msg);
        }
    }
    // Push to everyone in the conversation. Recipients also get a badge
    // signal on their own channel, so a closed conversation still counts.
    const container = channelId;
    realtime.toContainer(container, 'message', {
        id: msg.id,
        container_id: container,
        sender_id: msg.senderId,
        sender_name: msg.senderName,
        sender_avatar_url: msg.senderAvatarUrl,
        text: msg.body,
        type: msg.type,
        attachments: msg.attachments,
        sent_at: Number(msg.timestamp),
        status: msg.status,
        reply_to: msg.reply_to,
        forwarded_from: msg.forwarded_from,
    });
    const isDm = channelId && channelId.includes('_');
    const channelName = !isDm ? (await Channel.findByPk(channelId, { attributes: ['name'] }))?.name : null;
    for (const uid of recipientIds) {
        if (uid === senderId) continue;
        realtime.toUser(uid, 'unread-changed', { container_id: container });
        // Someone already mentioned gets that push instead (see
        // routeMentionNotification above) — not both for the same message.
        if (mentionedIds.has(uid)) continue;
        Promise.all([
            User.findByPk(uid),
            ConversationPref.findOne({ where: { userId: uid, containerId: container } }),
        ]).then(([recipient, pref]) => {
            if (!recipient || isUserDnd(recipient) || isConversationMuted(pref)) return;
            sendPushNotification(recipient, {
                title: isDm ? senderName : `${senderName} in #${channelName || '...'}`,
                body: body || (mediaUrl ? 'Sent an attachment' : ''),
                data: { container_id: container, message_id: msg.id },
                tag: container,
            });
        });
    }
    // Channels only (a DM's container id contains '_') — and never for a
    // workflow's own post, which would let a badly-configured workflow
    // (trigger keyword happens to appear in its own action's message)
    // re-trigger itself forever.
    if (channelId && !channelId.includes('_') && !senderName?.startsWith('⚡ ')) {
        triggerWorkflows(channelId, 'message_contains', { text: body, triggerUserName: senderName });
    }
    return msg;
}

/**
 * POSTs a signed JSON payload to an app-owned webhook URL and returns the
 * parsed JSON response (capped, non-redirect-following, timed out). Shared
 * by slash commands, mention events, and button-click interactions so all
 * three sign and transport requests identically instead of drifting apart.
 *
 * Signing key: App.client_secret_hash is SHA-256(plaintext secret) — the app
 * independently derives the same value from the secret it was given at
 * registration, so it doubles as a shared HMAC key without CU Orbit ever
 * persisting the plaintext secret.
 */
async function postSignedWebhook(url, app, payload, timeoutMs = 3000) {
    const raw = JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', app.client_secret_hash).update(raw).digest('hex');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let resp;
    try {
        resp = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CU-Orbit-Signature': signature },
            body: raw,
            redirect: 'manual',
            signal: controller.signal,
        });
    } finally {
        clearTimeout(timeout);
    }
    // Treat any redirect as a failure rather than following it — closes a
    // validated-https-then-redirects-to-internal-http bypass.
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
        throw new Error('webhook returned a redirect');
    }
    if (!resp.ok) throw new Error(`webhook responded ${resp.status}`);
    const capped = (await resp.text()).slice(0, 65536);
    return capped ? JSON.parse(capped) : {};
}

/**
 * Every registered slash command from an approved (non-suspended, non-
 * pending) app — not admin-gated, since any member who can type a message
 * should be able to see what "/" autocompletes to, same as Slack. Backs the
 * composer's slash-command suggestion dropdown on web and mobile.
 */
app.get('/api/slash-commands', auth.requireAuth, async (req, res) => {
    try {
        const approvedAppIds = (await App.findAll({ where: { status: 'approved' }, attributes: ['id'] })).map((a) => a.id);
        const rows = approvedAppIds.length
            ? await SlashCommand.findAll({ where: { app_id: { [Op.in]: approvedAppIds } }, order: [['command', 'ASC']] })
            : [];
        res.json(rows.map((r) => ({ command: r.command, description: r.description, usage_hint: r.usage_hint })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * Fires a matched slash command's webhook and posts the app's response (or a
 * timeout notice) into the channel as the app's bot. Synchronous-only for
 * Phase 1 — no response_url/async ack yet, matching Slack's oldest, simplest
 * command contract.
 */
async function dispatchSlashCommand(slash, { text, user, channelId }) {
    const start = Date.now();
    let responseText = null;
    let responseType = 'in_channel';
    try {
        const app = await App.findByPk(slash.app_id);
        if (!app) throw new Error('app not found');
        const parsed = await postSignedWebhook(slash.webhook_url, app, {
            command: `/${slash.command}`, text, user_id: user.id, user_name: user.name, channel_id: channelId,
        });
        responseText = typeof parsed.text === 'string' ? parsed.text : '';
        // Only "ephemeral" opts out of the default — an app that omits
        // response_type, or sends anything else, posts in_channel, matching
        // Slack's own default for a slash-command reply.
        if (parsed.response_type === 'ephemeral') responseType = 'ephemeral';
    } catch (e) {
        console.error('[SLASH-COMMAND]', slash.command, 'failed after', Date.now() - start, 'ms:', e.message);
        responseText = `\`/${slash.command}\` didn't respond in time.`;
    }

    const installation = await AppInstallation.findOne({ where: { app_id: slash.app_id, status: 'active' } });
    const botUser = installation?.bot_user_id ? await User.findByPk(installation.bot_user_id) : null;
    if (!botUser) return { error: 'app_unavailable', message: 'This app is not installed.' };

    if (responseType === 'ephemeral') {
        // Never persisted, never broadcast to the channel — pushed only to
        // the person who ran the command, over their own socket room. No
        // "ephemeral message" concept exists in the Message table (that's a
        // bigger, later piece of work); this is the realtime-only version.
        realtime.toUser(user.id, 'ephemeral', {
            channel_id: channelId, app_name: botUser.name, text: responseText, at: Date.now(),
        });
        return { ephemeral: true, text: responseText };
    }

    return createMessage({
        senderId: botUser.id, senderName: botUser.name, senderAvatarUrl: botUser.avatarUrl,
        body: responseText, channelId, type: 'text',
    });
}

/**
 * Events API equivalent: notifies one installed, subscribed app that its bot
 * was @mentioned. Fire-and-forget from createMessage's perspective — a slow
 * or dead app-mention listener must never delay the message the mention was
 * part of, unlike a slash command (which the user is actively waiting on).
 */
async function notifyAppMention(botUser, { message, mentioningUser, channelId }) {
    if (!botUser?.app_id) return;
    try {
        const app = await App.findByPk(botUser.app_id);
        if (!app || app.status !== 'approved' || !app.events_webhook_url) return;
        if (!(app.event_subscriptions || []).includes('app_mention')) return;
        const installation = await AppInstallation.findOne({ where: { app_id: app.id, status: 'active' } });
        if (!installation) return;
        await postSignedWebhook(app.events_webhook_url, app, {
            type: 'app_mention',
            text: message.body, message_id: message.id, channel_id: channelId,
            user_id: mentioningUser.id, user_name: mentioningUser.name,
            installation_id: installation.id,
        }, 5000);
    } catch (e) {
        console.error('[APP-EVENT] app_mention failed:', e.message);
    }
}

/**
 * A human clicked an interactive button in a bot-posted message. Unlike
 * mention events this is synchronous — the clicking user is waiting to see
 * the result — but still capped at 3s, same SLA as a slash command.
 */
async function dispatchInteraction(app, installation, { actionId, value, user, channelId, messageId }) {
    return postSignedWebhook(app.events_webhook_url, app, {
        type: 'interaction', action_id: actionId, value: value ?? null,
        user_id: user.id, user_name: user.name, channel_id: channelId,
        message_id: messageId, installation_id: installation.id,
    }, 3000);
}

// --- Scheduled messages ("Send later") ---

app.post('/api/scheduled-messages', auth.requireAuth, async (req, res) => {
    try {
        const { channelId, body, type, mediaUrl, mediaName, mediaMimeType, replyToId, enrichedMentions, sendAt } = req.body;
        if (!channelId || !(await canAccessContainer(req.user.id, channelId, req.user))) {
            return res.status(403).json({ error: 'forbidden', message: 'Not a participant in this conversation' });
        }
        if (!body && !mediaUrl) return res.status(400).json({ error: 'bad_request', message: 'body or media required' });
        const when = new Date(sendAt);
        // A minute of slack rather than "> now" exactly — the composer's
        // picker and the server's clock are never perfectly in sync.
        if (isNaN(when) || when.getTime() < Date.now() + 60000) {
            return res.status(400).json({ error: 'bad_request', message: 'sendAt must be at least a minute in the future' });
        }
        const sender = await User.findByPk(req.user.id);
        const scheduled = await ScheduledMessage.create({
            sender_id: req.user.id, sender_name: sender?.name || req.user.email, sender_avatar_url: sender?.avatarUrl,
            channel_id: channelId, body: body || null, type: type || 'text',
            media_url: mediaUrl || null, media_name: mediaName || null, media_mime_type: mediaMimeType || null,
            reply_to_id: replyToId || null, enriched_mentions: enrichedMentions || null,
            send_at: when, status: 'pending',
        });
        res.json(scheduled);
    } catch (e) { console.error('[scheduled-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/** Only the sender's own queued messages — never another member's, even a
 *  channel admin's, since a scheduled send is private until it actually posts. */
app.get('/api/scheduled-messages', auth.requireAuth, async (req, res) => {
    try {
        const where = { sender_id: req.user.id, status: 'pending' };
        if (req.query.container_id) where.channel_id = String(req.query.container_id);
        const rows = await ScheduledMessage.findAll({ where, order: [['send_at', 'ASC']] });
        res.json(rows);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/scheduled-messages/:id', auth.requireAuth, async (req, res) => {
    try {
        const row = await ScheduledMessage.findOne({ where: { id: req.params.id, sender_id: req.user.id } });
        if (!row) return res.status(404).json({ error: 'not_found' });
        if (row.status !== 'pending') return res.status(400).json({ error: 'bad_request', message: 'Already sent or canceled' });
        if (req.body.body !== undefined) row.body = req.body.body;
        if (req.body.sendAt !== undefined) {
            const when = new Date(req.body.sendAt);
            if (isNaN(when) || when.getTime() < Date.now() + 60000) {
                return res.status(400).json({ error: 'bad_request', message: 'sendAt must be at least a minute in the future' });
            }
            row.send_at = when;
        }
        await row.save();
        res.json(row);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/scheduled-messages/:id', auth.requireAuth, async (req, res) => {
    try {
        const row = await ScheduledMessage.findOne({ where: { id: req.params.id, sender_id: req.user.id } });
        if (!row) return res.status(404).json({ error: 'not_found' });
        if (row.status !== 'pending') return res.status(400).json({ error: 'bad_request', message: 'Already sent or canceled' });
        row.status = 'canceled';
        await row.save();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** The sweep — finds due rows and posts them through the exact same
 *  createMessage() a live send uses. Runs one at a time (not in parallel)
 *  so a burst of due messages doesn't hammer the DB/socket layer at once;
 *  a scheduled message landing a few seconds late is a non-issue, unlike
 *  a live send needing to feel instant. */
async function sendDueScheduledMessages() {
    try {
        const due = await ScheduledMessage.findAll({ where: { status: 'pending', send_at: { [Op.lte]: new Date() } } });
        for (const row of due) {
            try {
                const msg = await createMessage({
                    senderId: row.sender_id, senderName: row.sender_name, senderAvatarUrl: row.sender_avatar_url,
                    body: row.body, channelId: row.channel_id, type: row.type,
                    mediaUrl: row.media_url, mediaName: row.media_name, mediaMimeType: row.media_mime_type,
                    replyToId: row.reply_to_id, enrichedMentions: row.enriched_mentions,
                });
                row.status = 'sent';
                row.sent_message_id = msg.id;
            } catch (e) {
                console.error('[scheduled-send] failed for', row.id, e.message);
                row.status = 'failed';
            }
            await row.save();
        }
    } catch (e) {
        console.error('[scheduled-sweep]', e.message);
    }
}
setInterval(sendDueScheduledMessages, 20000);

/** "Remind me about this" — minutesFromNow or an explicit ISO remindAt. */
app.post('/api/messages/:id/remind', auth.requireAuth, async (req, res) => {
    try {
        const message = await Message.findByPk(req.params.id);
        if (!message) return res.status(404).json({ error: 'not_found' });
        let remindAt;
        if (req.body.minutesFromNow != null) {
            const minutes = Number(req.body.minutesFromNow);
            if (!Number.isFinite(minutes) || minutes < 1) return res.status(400).json({ error: 'bad_request' });
            remindAt = Date.now() + minutes * 60000;
        } else if (req.body.remindAt) {
            const when = new Date(req.body.remindAt).getTime();
            if (!when || when < Date.now() + 60000) return res.status(400).json({ error: 'bad_request', message: 'remindAt must be at least a minute in the future' });
            remindAt = when;
        } else {
            return res.status(400).json({ error: 'bad_request', message: 'minutesFromNow or remindAt required' });
        }
        // Message's own field is channelId (camelCase) — reading the
        // snake_case `message.channel_id` here was always undefined, which
        // violates Reminder.channel_id's allowNull:false and threw on
        // every single call; the client's .catch(() => {}) just swallowed
        // it, so "Remind me" silently did nothing for every message ever.
        const row = await Reminder.create({
            user_id: req.user.id, message_id: message.id, channel_id: message.channelId || message.dm_id, remind_at: remindAt,
        });
        res.json(row);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/api/reminders', auth.requireAuth, async (req, res) => {
    try {
        const rows = await Reminder.findAll({ where: { user_id: req.user.id, fired_at: null }, order: [['remind_at', 'ASC']] });
        const messages = await Message.findAll({ where: { id: { [Op.in]: rows.map((r) => r.message_id) } } });
        const byId = new Map(messages.map((m) => [m.id, m]));
        res.json(rows.map((r) => ({
            id: r.id, remind_at: Number(r.remind_at), channel_id: r.channel_id, message_id: r.message_id,
            message_text: byId.get(r.message_id)?.body || null,
            message_sender_name: byId.get(r.message_id)?.sender_name || null,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/reminders/:id', auth.requireAuth, async (req, res) => {
    try {
        const row = await Reminder.findOne({ where: { id: req.params.id, user_id: req.user.id } });
        if (!row) return res.status(404).json({ error: 'not_found' });
        await row.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** The sweep — same one-at-a-time pattern as sendDueScheduledMessages. A
 *  reminder landing a few seconds late is a non-issue. */
async function sendDueReminders() {
    try {
        const due = await Reminder.findAll({ where: { fired_at: null, remind_at: { [Op.lte]: Date.now() } } });
        for (const row of due) {
            try {
                const [user, message] = await Promise.all([
                    User.findByPk(row.user_id),
                    Message.findByPk(row.message_id),
                ]);
                if (user) {
                    await sendPushNotification(user, {
                        title: 'Reminder',
                        body: message?.body || 'You asked to be reminded about this message.',
                        data: { type: 'reminder', container_id: row.channel_id, message_id: row.message_id },
                        tag: `reminder-${row.id}`,
                    });
                    realtime.toUser(user.id, 'reminder', {
                        id: row.id, channel_id: row.channel_id, message_id: row.message_id,
                        message_text: message?.body || null,
                    });
                }
                row.fired_at = Date.now();
            } catch (e) {
                console.error('[reminder-send] failed for', row.id, e.message);
                row.fired_at = Date.now();   // don't retry a broken row forever
            }
            await row.save();
        }
    } catch (e) {
        console.error('[reminder-sweep]', e.message);
    }
}
setInterval(sendDueReminders, 20000);

/** Clears a status that's past its expiry — "in a meeting" for 1h shouldn't
 *  still say so a week later. A minute of drift on when exactly it clears
 *  is a non-issue, same reasoning as the scheduled-message sweep above. */
async function clearExpiredStatuses() {
    try {
        await User.update(
            { status_text: '', status_emoji: '✨', status_expires_at: null },
            { where: { status_expires_at: { [Op.lte]: new Date() } } }
        );
    } catch (e) {
        console.error('[status-expiry-sweep]', e.message);
    }
}
setInterval(clearExpiredStatuses, 60000);

const DIGEST_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Once a day per user (checked every 30 min so a restart doesn't miss the
 *  window), a plain-text email summarizing unread mentions/messages — only
 *  sent when there's actually something to report, but last_digest_sent_at
 *  advances either way so a quiet user isn't re-checked every sweep. Opt-
 *  out, not opt-in, matching Slack's own default. */
async function sendDailyDigests() {
    if (!mailer) return;
    try {
        const cutoff = new Date(Date.now() - DIGEST_INTERVAL_MS);
        const due = await User.findAll({
            where: {
                email_digest_opt_out: false,
                [Op.or]: [{ last_digest_sent_at: null }, { last_digest_sent_at: { [Op.lte]: cutoff } }],
            },
        });
        for (const user of due) {
            const to = user.campus_email || user.email;
            if (!to) { user.last_digest_sent_at = new Date(); await user.save(); continue; }
            try {
                const [{ total }, mentionCount] = await Promise.all([
                    getUnreadTotal(user.id),
                    Mention.count({ where: { mentioned_user_id: user.id, is_read: false } }),
                ]);
                if (total > 0) {
                    await mailer.sendMail({
                        from: process.env.SMTP_FROM || process.env.SMTP_USER,
                        to,
                        subject: mentionCount > 0
                            ? `${mentionCount} mention${mentionCount === 1 ? '' : 's'} and ${total} unread message${total === 1 ? '' : 's'} on Let's Connect`
                            : `${total} unread message${total === 1 ? '' : 's'} on Let's Connect`,
                        text: `You have ${total} unread message${total === 1 ? '' : 's'}${mentionCount > 0 ? `, including ${mentionCount} mention${mentionCount === 1 ? '' : 's'}` : ''} waiting on Let's Connect.\n\nOpen the app to catch up: https://letsconnect.cutm.ac.in/portal\n\nTurn this email off any time in Settings.`,
                    });
                }
                user.last_digest_sent_at = new Date();
                await user.save();
            } catch (e) {
                console.error('[digest] failed for', user.id, e.message);
            }
        }
    } catch (e) {
        console.error('[digest-sweep]', e.message);
    }
}
setInterval(sendDailyDigests, 30 * 60000);

// --- Workflow Builder ---
//
// One trigger + one action per workflow (not Slack's full multi-step visual
// canvas) — still genuinely no-code: pick a trigger, fill in its config,
// pick an action, fill in its config, done.

/** Runs as its creator (a real user, so an avatar tap never dangles) with a
 *  ⚡-prefixed display name so an automated post still reads as automated. */
async function executeWorkflowAction(workflow, ctx) {
    try {
        const substitute = (s) => String(s || '').replace(/\{\{user\}\}/g, ctx.triggerUserName || 'someone');
        if (workflow.action_type === 'post_message') {
            const body = substitute(workflow.action_config?.body).trim();
            if (!body) return;
            await createMessage({
                senderId: workflow.created_by, senderName: `⚡ ${workflow.name}`, senderAvatarUrl: null,
                body, channelId: workflow.channel_id, type: 'text',
            });
        } else if (workflow.action_type === 'add_list_item') {
            const listId = workflow.action_config?.list_id;
            if (!listId) return;
            const titleField = await ListField.findOne({ where: { list_id: listId, is_title_field: true } });
            const body = substitute(workflow.action_config?.body).trim();
            if (!body) return;
            const maxPos = await ListItem.max('position', { where: { list_id: listId, parent_item_id: null } });
            await ListItem.create({
                list_id: listId, values: titleField ? { [titleField.id]: body.slice(0, 500) } : {},
                created_by: workflow.created_by, position: (Number.isFinite(maxPos) ? maxPos : -1) + 1,
            });
        }
    } catch (e) {
        console.error('[workflow-action]', workflow.id, e.message);
    }
}

/** Fire-and-forget from the caller's perspective — a workflow misfiring or
 *  running slow must never delay the message send / channel join that
 *  triggered it. */
async function triggerWorkflows(channelId, triggerType, ctx = {}) {
    try {
        const workflows = await Workflow.findAll({ where: { channel_id: channelId, trigger_type: triggerType, is_active: true } });
        for (const wf of workflows) {
            if (triggerType === 'message_contains') {
                const keyword = String(wf.trigger_config?.keyword || '').toLowerCase().trim();
                if (!keyword || !(ctx.text || '').toLowerCase().includes(keyword)) continue;
            }
            executeWorkflowAction(wf, ctx);
        }
    } catch (e) {
        console.error('[workflow-trigger]', e.message);
    }
}

/** The `schedule` trigger's sweep — evaluated once a minute, guarded by
 *  last_run_at so a workflow can't double-fire within the same window. */
async function runScheduledWorkflows() {
    try {
        const now = new Date();
        const workflows = await Workflow.findAll({ where: { trigger_type: 'schedule', is_active: true } });
        for (const wf of workflows) {
            const cfg = wf.trigger_config || {};
            if (Number(cfg.hour) !== now.getHours() || Number(cfg.minute) !== now.getMinutes()) continue;
            if (Array.isArray(cfg.days) && cfg.days.length && !cfg.days.includes(now.getDay())) continue;
            if (wf.last_run_at && now.getTime() - new Date(wf.last_run_at).getTime() < 55000) continue;
            wf.last_run_at = now;
            await wf.save();
            executeWorkflowAction(wf, {});
        }
    } catch (e) {
        console.error('[workflow-schedule]', e.message);
    }
}
setInterval(runScheduledWorkflows, 30000);

app.get('/api/channels/:channelId/workflows', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.status(403).json({ error: 'forbidden' });
        const rows = await Workflow.findAll({ where: { channel_id: req.params.channelId }, order: [['createdAt', 'DESC']] });
        res.json(rows);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

const WORKFLOW_TRIGGER_TYPES = ['message_contains', 'member_joined', 'schedule'];
const WORKFLOW_ACTION_TYPES = ['post_message', 'add_list_item'];

app.post('/api/channels/:channelId/workflows', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.status(403).json({ error: 'forbidden' });
        const { name, trigger_type, trigger_config, action_type, action_config } = req.body;
        if (!name || !String(name).trim()) return res.status(400).json({ error: 'bad_request', message: 'name required' });
        if (!WORKFLOW_TRIGGER_TYPES.includes(trigger_type)) return res.status(400).json({ error: 'bad_request', message: 'invalid trigger_type' });
        if (!WORKFLOW_ACTION_TYPES.includes(action_type)) return res.status(400).json({ error: 'bad_request', message: 'invalid action_type' });
        const workflow = await Workflow.create({
            channel_id: req.params.channelId, name: String(name).trim().slice(0, 120), created_by: req.user.id,
            trigger_type, trigger_config: trigger_config || {}, action_type, action_config: action_config || {},
        });
        await logAudit(req.user, 'workflow.created', 'workflow', workflow.id, workflow.name);
        res.json(workflow);
    } catch (e) { console.error('[workflow-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/workflows/:id', auth.requireAuth, async (req, res) => {
    try {
        const workflow = await Workflow.findByPk(req.params.id);
        if (!workflow) return res.status(404).json({ error: 'not_found' });
        if (!(await canViewChannel(req.user.id, workflow.channel_id, req.user))) return res.status(403).json({ error: 'forbidden' });
        if (req.body.name !== undefined) workflow.name = String(req.body.name).trim().slice(0, 120) || workflow.name;
        if (req.body.is_active !== undefined) workflow.is_active = !!req.body.is_active;
        if (req.body.trigger_type !== undefined && WORKFLOW_TRIGGER_TYPES.includes(req.body.trigger_type)) workflow.trigger_type = req.body.trigger_type;
        if (req.body.trigger_config !== undefined) workflow.trigger_config = req.body.trigger_config;
        if (req.body.action_type !== undefined && WORKFLOW_ACTION_TYPES.includes(req.body.action_type)) workflow.action_type = req.body.action_type;
        if (req.body.action_config !== undefined) workflow.action_config = req.body.action_config;
        await workflow.save();
        res.json(workflow);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/workflows/:id', auth.requireAuth, async (req, res) => {
    try {
        const workflow = await Workflow.findByPk(req.params.id);
        if (!workflow) return res.status(404).json({ error: 'not_found' });
        if (!(await canViewChannel(req.user.id, workflow.channel_id, req.user))) return res.status(403).json({ error: 'forbidden' });
        await logAudit(req.user, 'workflow.deleted', 'workflow', workflow.id, workflow.name);
        await workflow.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/messages', auth.requireAuth, async (req, res) => {
    try {
        const { body, channelId, type, mediaUrl, mediaName, mediaMimeType, mentions, enrichedMentions, replyToId, forwardedFromName } = req.body;

        // Sender identity comes from the session, never the request body — a
        // client-supplied senderId let anyone post as anyone. Display fields are
        // read from the user record for the same reason.
        const sender = await User.findByPk(req.user.id);
        if (!sender) return res.status(401).json({ error: 'unauthorized', message: 'Unknown user' });
        const senderId = sender.id;
        const senderName = sender.name;
        const senderAvatarUrl = sender.avatarUrl;

        // Membership check: a channel id addresses a channel, an id containing
        // '_' addresses a DM room. Both must include the sender.
        if (channelId) {
            if (channelId.includes('_')) {
                if (!channelId.split('_').includes(senderId)) {
                    return res.status(403).json({ error: 'forbidden', message: 'Not a participant in this conversation' });
                }
                const otherUserId = channelId.split('_').find((id) => id !== senderId);
                if (otherUserId) {
                    const blocked = await Block.findOne({
                        where: {
                            [Op.or]: [
                                { blocker_id: senderId, blocked_id: otherUserId },
                                { blocker_id: otherUserId, blocked_id: senderId },
                            ],
                        },
                    });
                    if (blocked) {
                        return res.status(403).json({
                            error: 'blocked',
                            message: blocked.blocker_id === senderId
                                ? "You've blocked this person — unblock them to send a message."
                                : "You can't message this person.",
                        });
                    }
                }
            } else {
                const member = await ChannelMember.findOne({ where: { channelId, userId: senderId } });
                if (!member) return res.status(403).json({ error: 'forbidden', message: 'Not a member of this channel' });
            }
        }
        if (channelId && !channelId.includes('_')) {
             const ch = await Channel.findByPk(channelId);
             // Deactivated channels are read/write-locked for everyone, no
             // admin bypass — "no one can message there until he makes it
             // active again" is the whole point of deactivate-over-delete.
             if (ch && ch.is_active === false) {
                 return res.status(403).json({ error: 'channel_deactivated', message: 'This channel has been deactivated' });
             }
             if (ch && ch.archived_at) {
                 return res.status(403).json({ error: 'channel_archived', message: 'This channel is archived — unarchive it to send messages' });
             }
             if (ch && ch.restricted_messaging) {
                 const member = await ChannelMember.findOne({ where: { channelId, userId: senderId } });
                 if (member && member.role !== 'admin') {
                     return res.status(403).json({ error: 'Only admins can send messages' });
                 }
             }
        }

        // Slash command interception: a channel message starting with "/foo"
        // that matches a registered SlashCommand doesn't get posted as literal
        // text — it's dispatched to the owning app's webhook instead. No
        // match falls through and posts normally (matches Slack's own
        // behavior for a typo'd command, rather than a silent dead end).
        if (channelId && !channelId.includes('_') && body && body.trim().startsWith('/')) {
            const trimmed = body.trim();
            const firstSpace = trimmed.indexOf(' ');
            const cmdName = (firstSpace === -1 ? trimmed.slice(1) : trimmed.slice(1, firstSpace)).toLowerCase();
            const cmdText = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();
            const slash = cmdName ? await SlashCommand.findOne({ where: { command: cmdName } }) : null;
            if (slash) {
                const result = await dispatchSlashCommand(slash, { text: cmdText, user: sender, channelId });
                return res.json(result);
            }
        }

        const msg = await createMessage({ senderId, senderName, senderAvatarUrl, body, channelId, type, mediaUrl, mediaName, mediaMimeType, replyToId, forwardedFromName, enrichedMentions });
        res.json(msg);
    } catch (e) {
        console.error('[MSG-ERROR]', e);
        res.status(500).json(e);
    }
});

app.put('/api/messages/:id', auth.requireAuth, async (req, res) => {
    try {
        const { body, status, pinned } = req.body;
        const msg = await Message.findByPk(req.params.id);
        if (!msg || msg.deleted_at) return res.status(404).json({ error: 'Message not found' });

        // "SUPERADMIN: Edit any message (anytime)" / "ADMIN: cannot edit other
        // people's messages" — unlike delete, a channel admin has no edit
        // override here, only a global admin does; everyone else edits only
        // their own, within the same grace window as deleting their own.
        if (body !== undefined) {
            const isAuthor = msg.senderId === req.user.id;
            if (!isAuthor && !isGroupAdmin(req.user)) {
                return res.status(403).json({ error: 'forbidden', message: 'Only the author or a workspace admin can edit this message' });
            }
            if (isAuthor && !isGroupAdmin(req.user) && Date.now() - Number(msg.timestamp) > SELF_EDIT_WINDOW_MS) {
                return res.status(403).json({ error: 'forbidden', message: 'This message is too old to edit yourself — ask a workspace admin' });
            }
            msg.edit_history = [...(msg.edit_history || []), { body: msg.body, edited_at: msg.edited_at || msg.timestamp }];
            msg.body = body;
            msg.edited_at = new Date();
            if (!isAuthor) await logAudit(req.user, 'message.edited', 'message', msg.id, `by admin, container ${msg.channelId || msg.dm_id}`);
        }

        // Status is a read receipt, so recipients set it — but only forward, and
        // never on their own message. Without the sender check, anyone could mark
        // another person's message as read on their behalf.
        if (status !== undefined) {
            if (!['sent', 'delivered', 'read'].includes(status)) {
                return res.status(400).json({ error: 'bad_request', message: 'Invalid status' });
            }
            if (msg.senderId !== req.user.id) msg.status = status;
        }

        // Pinning is a container-wide flag ("important, everyone should see
        // this"), not per-user — anyone with access to the conversation may
        // set it, same bar as reading it at all. Only one message may be
        // pinned per conversation at a time — pinning a new one replaces
        // whichever was pinned before, unlike starring which has no limit.
        if (pinned !== undefined) {
            const containerId = msg.channelId || msg.dm_id;
            if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
                return res.status(403).json({ error: 'forbidden', message: 'Not a participant in this conversation' });
            }
            if (pinned) {
                await Message.update(
                    { is_pinned: false },
                    { where: { [Op.or]: [{ channelId: containerId }, { dm_id: containerId }], is_pinned: true, id: { [Op.ne]: msg.id } } }
                );
            }
            msg.is_pinned = !!pinned;
        }

        await msg.save();
        res.json(msg);
    } catch (e) { res.status(500).json(e); }
});

/**
 * Toggle a reaction. The Android app has called this route since it shipped
 * (ApiService.kt's reactToMessage) but the server never implemented it, so
 * every reaction attempt has 404'd in production until now.
 *
 * Identity comes from the session, not the request body — same reasoning as
 * POST /api/messages: a client-supplied userId would let anyone react as
 * anyone. One reaction per (user, emoji) pair; posting the same emoji again
 * removes it, mirroring how Slack/WhatsApp-style reaction toggles behave.
 */
app.post('/api/messages/:id/reactions', auth.requireAuth, async (req, res) => {
    try {
        const { emoji } = req.body;
        if (!emoji) return res.status(400).json({ error: 'bad_request', message: 'emoji required' });

        const msg = await Message.findByPk(req.params.id);
        if (!msg) return res.status(404).json({ error: 'not_found', message: 'Message not found' });

        const userId = req.user.id;
        const sender = await User.findByPk(userId);
        const userName = sender ? sender.name : req.user.email;

        const existing = msg.reactions || [];
        const already = existing.some((r) => r.userId === userId && r.emoji === emoji);
        const reactions = already
            ? existing.filter((r) => !(r.userId === userId && r.emoji === emoji))
            : [...existing, { userId, userName, emoji }];

        msg.reactions = reactions;
        await msg.save();

        const containerId = msg.channelId || msg.dm_id;
        realtime.toContainer(containerId, 'message', {
            id: msg.id,
            container_id: containerId,
            sender_id: msg.senderId,
            sender_name: msg.senderName,
            sender_avatar_url: msg.senderAvatarUrl,
            text: msg.body,
            type: msg.type,
            attachments: msg.attachments,
            reactions: msg.reactions,
            sent_at: Number(msg.timestamp),
            status: msg.status,
        });

        res.json(msg);
    } catch (e) {
        console.error('[REACTION-ERROR]', e);
        res.status(500).json(e);
    }
});

/** "Star" a message — a private bookmark, never visible to anyone else. */
app.post('/api/messages/:id/star', auth.requireAuth, async (req, res) => {
    try {
        const msg = await Message.findByPk(req.params.id);
        if (!msg || msg.deleted_at) return res.status(404).json({ error: 'not_found' });
        const containerId = msg.channelId || msg.dm_id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        await StarredMessage.findOrCreate({
            where: { user_id: req.user.id, message_id: msg.id },
            defaults: { container_id: containerId },
        });
        res.json({ success: true, starred: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/messages/:id/star', auth.requireAuth, async (req, res) => {
    try {
        await StarredMessage.destroy({ where: { user_id: req.user.id, message_id: req.params.id } });
        res.json({ success: true, starred: false });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** All of the caller's starred messages, optionally scoped to one conversation. */
app.get('/api/starred', auth.requireAuth, async (req, res) => {
    try {
        const where = { user_id: req.user.id };
        if (req.query.container_id) where.container_id = req.query.container_id;
        const stars = await StarredMessage.findAll({ where, order: [['createdAt', 'DESC']] });
        const messageIds = stars.map((s) => s.message_id);
        const messages = messageIds.length
            ? await Message.findAll({ where: { id: { [Op.in]: messageIds }, deleted_at: null } })
            : [];
        const byId = new Map(messages.map((m) => [m.id, m]));
        res.json(stars.map((s) => byId.get(s.message_id)).filter(Boolean).map((m) => ({
            id: m.id, container_id: m.channelId || m.dm_id, sender_id: m.senderId, sender_name: m.senderName,
            text: m.body, type: m.type, attachments: m.attachments, sent_at: Number(m.timestamp),
        })));
    } catch (e) { res.status(500).json([]); }
});

/** "View all pinned messages" for a channel or DM. */
app.get('/api/containers/:id/pinned', auth.requireAuth, async (req, res) => {
    try {
        const containerId = req.params.id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const messages = await Message.findAll({
            where: { [Op.or]: [{ channelId: containerId }, { dm_id: containerId }], is_pinned: true, deleted_at: null },
            order: [['timestamp', 'DESC']],
        });
        res.json(messages.map((m) => ({
            id: m.id, container_id: containerId, sender_id: m.senderId, sender_name: m.senderName,
            text: m.body, type: m.type, attachments: m.attachments, sent_at: Number(m.timestamp),
        })));
    } catch (e) { res.status(500).json([]); }
});

// Matches the client's own link-detection (web/src/lib/markdown.jsx,
// mobile/src/lib/markdown.tsx) — bare domains too, not just an explicit
// http(s):// scheme, so a message the client renders as a link also shows
// up in the Shared Media "Links" tab.
const LINK_REGEX = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:\/\S*)?/i;

/**
 * "Shared media" browser for a channel/DM's info panel — Photos / Videos /
 * Documents / Links, matching the category chips Slack shows there.
 */
app.get('/api/containers/:id/media', auth.requireAuth, async (req, res) => {
    try {
        const containerId = req.params.id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const category = String(req.query.type || 'image');
        const where = { [Op.or]: [{ channelId: containerId }, { dm_id: containerId }], deleted_at: null };
        if (category === 'link') {
            // No SQL pre-filter here — a bare-domain link ("cutm.ac.in", no
            // "http") wouldn't match a LIKE '%http%' filter at all, so that
            // link would never reach the in-memory LINK_REGEX test below no
            // matter how broad it got. Filtering purely in memory (over the
            // same 200-row recency cap every other category uses) is simpler
            // and catches every link shape the client itself recognizes.
        } else if (category === 'document') {
            // "Files" covers every non-media attachment — plain files and
            // voice notes alike, matching the Files tab in the shared-media
            // gallery (voice notes had no way to show up here at all before).
            where.type = { [Op.in]: ['file', 'voice'] };
        } else {
            const typeMap = { image: 'image', video: 'video' };
            where.type = typeMap[category] || 'image';
        }
        const messages = await Message.findAll({ where, order: [['timestamp', 'DESC']], limit: 200 });
        const filtered = category === 'link' ? messages.filter((m) => LINK_REGEX.test(m.body || '')) : messages;
        res.json(filtered.map((m) => ({
            id: m.id, container_id: containerId, sender_id: m.senderId, sender_name: m.senderName,
            text: m.body, type: m.type, attachments: m.attachments, sent_at: Number(m.timestamp),
            links: category === 'link' ? (m.body.match(new RegExp(LINK_REGEX, 'gi')) || []) : undefined,
        })));
    } catch (e) { res.status(500).json([]); }
});

/** Vote counts + "did I vote" shape shared by every poll read path. */
async function pollSummary(poll, userId) {
    const votes = await PollVote.findAll({ where: { poll_id: poll.id } });
    const counts = (poll.options || []).map((_, i) => votes.filter((v) => v.option_index === i).length);
    const totalMembers = await ChannelMember.count({ where: { channelId: poll.channel_id } });
    const voterIds = [...new Set(votes.map((v) => v.user_id))];
    const voterUsers = voterIds.length
        ? await User.findAll({ where: { id: { [Op.in]: voterIds } }, attributes: ['id', 'name', 'avatarUrl'] })
        : [];
    const voterById = new Map(voterUsers.map((u) => [u.id, u]));
    const voters = (poll.options || []).map((_, i) =>
        votes
            .filter((v) => v.option_index === i)
            .map((v) => {
                const u = voterById.get(v.user_id);
                return { id: v.user_id, name: u?.name || 'Unknown', avatarUrl: u?.avatarUrl || null };
            })
    );
    const myVotes = votes.filter((v) => v.user_id === userId).map((v) => v.option_index);
    const isAdmin = poll.created_by === userId || await canModerateContainer({ id: userId }, poll.channel_id);
    // The correct answer is withheld from anyone who hasn't voted yet — a
    // network inspector shouldn't be able to read it off the wire before
    // answering. The creator and any channel admin always see it, same as
    // they can already see every voter's pick.
    const revealAnswer = poll.quiz_mode && (myVotes.length > 0 || isAdmin);
    return {
        id: poll.id,
        channel_id: poll.channel_id,
        question: poll.question,
        options: poll.options,
        multiple_choice: poll.multiple_choice,
        closed: poll.closed,
        total_votes: votes.length,
        counts,
        voters,
        my_votes: myVotes,
        // A member can pick several options in a multiple-choice poll, so
        // "voted" is counted by distinct person, not by ballot.
        voted_members: voterIds.length,
        total_members: totalMembers,
        quiz_mode: !!poll.quiz_mode,
        option_images: poll.option_images || null,
        correct_option_index: revealAnswer ? poll.correct_option_index : null,
        my_correct: poll.quiz_mode && myVotes.length > 0 ? myVotes.includes(poll.correct_option_index) : null,
        // Admin-only engagement metric — how many of this quiz's voters got
        // it right. Meaningless (and withheld) for an ordinary poll.
        correct_count: poll.quiz_mode && revealAnswer ? counts[poll.correct_option_index] || 0 : null,
    };
}

/** "Polls in channels" — creating one posts a normal poll-type message alongside it. */
app.post('/api/channels/:id/polls', auth.requireAuth, async (req, res) => {
    try {
        const channelId = req.params.id;
        const { question, options, multipleChoice, quizMode, correctOptionIndex, optionImages } = req.body;
        if (!question || !Array.isArray(options) || options.length < 2) {
            return res.status(400).json({ error: 'bad_request', message: 'A poll needs a question and at least 2 options' });
        }
        if (quizMode && (!Number.isInteger(correctOptionIndex) || correctOptionIndex < 0 || correctOptionIndex >= options.length)) {
            return res.status(400).json({ error: 'bad_request', message: 'A quiz needs a correct answer selected' });
        }
        const member = await ChannelMember.findOne({ where: { channelId, userId: req.user.id } });
        if (!member && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Not a member of this channel' });
        }
        const sender = await User.findByPk(req.user.id);
        const poll = await Poll.create({
            channel_id: channelId, question, options: options.map(String),
            // A quiz has exactly one right answer, so it's always
            // single-choice regardless of what multipleChoice says.
            multiple_choice: quizMode ? false : !!multipleChoice,
            created_by: req.user.id,
            quiz_mode: !!quizMode,
            correct_option_index: quizMode ? correctOptionIndex : null,
            option_images: Array.isArray(optionImages) ? options.map((_, i) => optionImages[i] || null) : null,
        });
        const msg = await Message.create({
            senderId: sender.id, senderName: sender.name, senderAvatarUrl: sender.avatarUrl,
            channelId, type: 'poll', body: question, poll_id: poll.id,
        });
        const summary = await pollSummary(poll, req.user.id);
        realtime.toContainer(channelId, 'message', {
            id: msg.id, container_id: channelId, sender_id: msg.senderId, sender_name: msg.senderName,
            sender_avatar_url: msg.senderAvatarUrl, text: msg.body, type: 'poll', poll: summary,
            sent_at: Number(msg.timestamp), status: msg.status,
        });
        res.json({ message: msg, poll: summary });
    } catch (e) {
        console.error('[poll-create] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

app.get('/api/polls/:id', auth.requireAuth, async (req, res) => {
    try {
        const poll = await Poll.findByPk(req.params.id);
        if (!poll) return res.status(404).json({ error: 'not_found' });
        if (!(await canAccessContainer(req.user.id, poll.channel_id, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        res.json(await pollSummary(poll, req.user.id));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Toggles the caller's vote on one option; single-choice polls clear any other vote first. */
app.post('/api/polls/:id/vote', auth.requireAuth, async (req, res) => {
    try {
        const poll = await Poll.findByPk(req.params.id);
        if (!poll) return res.status(404).json({ error: 'not_found' });
        if (poll.closed) return res.status(403).json({ error: 'forbidden', message: 'This poll is closed' });
        if (!(await canAccessContainer(req.user.id, poll.channel_id, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const optionIndex = Number(req.body.optionIndex);
        if (!Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= (poll.options || []).length) {
            return res.status(400).json({ error: 'bad_request', message: 'Invalid option' });
        }
        const existing = await PollVote.findOne({ where: { poll_id: poll.id, user_id: req.user.id, option_index: optionIndex } });
        if (existing) {
            await existing.destroy();
        } else {
            if (!poll.multiple_choice) {
                await PollVote.destroy({ where: { poll_id: poll.id, user_id: req.user.id } });
            }
            await PollVote.create({ poll_id: poll.id, user_id: req.user.id, option_index: optionIndex });
        }
        const summary = await pollSummary(poll, req.user.id);
        realtime.toContainer(poll.channel_id, 'poll-updated', summary);
        res.json(summary);
    } catch (e) {
        console.error('[poll-vote] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

// --- Events (Slack Events-app equivalent: Event Bot posts an RSVP card) ---

/** RSVP counts + "my response" shape shared by every event read path —
 *  same role pollSummary plays for polls. */
async function eventSummary(event, userId) {
    const rsvps = await EventRsvp.findAll({ where: { event_id: event.id } });
    const counts = { yes: 0, no: 0, maybe: 0 };
    for (const r of rsvps) counts[r.response] = (counts[r.response] || 0) + 1;
    const mine = rsvps.find((r) => r.user_id === userId);
    return {
        id: event.id,
        channel_id: event.channel_id,
        created_by: event.created_by,
        created_by_name: event.created_by_name,
        title: event.title,
        description: event.description,
        event_at: Number(new Date(event.event_at)),
        counts,
        my_response: mine ? mine.response : null,
        is_past: new Date(event.event_at).getTime() < Date.now(),
    };
}

/** Any member of the channel can create an event — matching Slack, where
 *  anyone who can post can post an event card. Posts as Event Bot, not the
 *  creator, so it reads as an automated announcement (and so every event
 *  card looks the same regardless of who made it), same spirit as the
 *  ⚡-prefixed Workflow sender. */
app.post('/api/channels/:id/events', auth.requireAuth, async (req, res) => {
    try {
        const channelId = req.params.id;
        const { title, description, eventAt } = req.body;
        if (!title || !String(title).trim()) return res.status(400).json({ error: 'bad_request', message: 'title required' });
        const when = new Date(eventAt);
        if (isNaN(when)) return res.status(400).json({ error: 'bad_request', message: 'eventAt is required' });
        const member = await ChannelMember.findOne({ where: { channelId, userId: req.user.id } });
        if (!member && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Not a member of this channel' });
        }
        const event = await Event.create({
            channel_id: channelId, created_by: req.user.id, created_by_name: req.user.name,
            title: String(title).trim().slice(0, 255), description: description ? String(description).slice(0, 2000) : null,
            event_at: when,
        });
        await ensureBotMembership(channelId, EVENT_BOT_ID);
        const msg = await Message.create({
            senderId: EVENT_BOT_ID, senderName: 'Event Bot', senderAvatarUrl: '',
            channelId, type: 'event', body: event.title, event_id: event.id,
        });
        event.message_id = msg.id;
        await event.save();
        const summary = await eventSummary(event, req.user.id);
        realtime.toContainer(channelId, 'message', {
            id: msg.id, container_id: channelId, sender_id: msg.senderId, sender_name: msg.senderName,
            sender_avatar_url: msg.senderAvatarUrl, text: msg.body, type: 'event', event: summary,
            sent_at: Number(msg.timestamp), status: msg.status,
        });
        res.json({ message: msg, event: summary });
    } catch (e) {
        console.error('[event-create] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

app.get('/api/events/:id', auth.requireAuth, async (req, res) => {
    try {
        const event = await Event.findByPk(req.params.id);
        if (!event) return res.status(404).json({ error: 'not_found' });
        if (!(await canAccessContainer(req.user.id, event.channel_id, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        res.json(await eventSummary(event, req.user.id));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Sets/changes/clears the caller's own RSVP — one response per person,
 *  switching response just overwrites it (no separate "remove" action). */
app.post('/api/events/:id/rsvp', auth.requireAuth, async (req, res) => {
    try {
        const event = await Event.findByPk(req.params.id);
        if (!event) return res.status(404).json({ error: 'not_found' });
        if (!(await canAccessContainer(req.user.id, event.channel_id, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const response = req.body.response;
        if (!['yes', 'no', 'maybe'].includes(response)) {
            return res.status(400).json({ error: 'bad_request', message: 'response must be yes, no, or maybe' });
        }
        const [row] = await EventRsvp.findOrCreate({
            where: { event_id: event.id, user_id: req.user.id }, defaults: { response },
        });
        if (row.response !== response) { row.response = response; await row.save(); }
        const summary = await eventSummary(event, req.user.id);
        realtime.toContainer(event.channel_id, 'event-updated', summary);
        res.json(summary);
    } catch (e) {
        console.error('[event-rsvp] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** T-24h and T-1h reminders, posted as a normal Event Bot channel message
 *  (not a DM) — reuses createMessage's existing push-notification fan-out
 *  for free instead of building a second notification path. Evaluated
 *  every minute; the reminder windows below (a few minutes wide) make that
 *  safe without needing a cron-exact trigger. */
async function sendEventReminders() {
    try {
        const now = Date.now();
        const windowMs = 2 * 60000;   // sweep runs every 60s; a bit of slack
        const upcoming = await Event.findAll({
            where: { event_at: { [Op.gte]: new Date(now) }, [Op.or]: [{ reminder_24h_sent: false }, { reminder_1h_sent: false }] },
        });
        for (const event of upcoming) {
            const diff = new Date(event.event_at).getTime() - now;
            try {
                if (!event.reminder_24h_sent && diff <= 24 * 3600000 && diff > 24 * 3600000 - windowMs) {
                    await createMessage({
                        senderId: EVENT_BOT_ID, senderName: 'Event Bot', senderAvatarUrl: '',
                        body: `⏰ Reminder: **${event.title}** is tomorrow at ${new Date(event.event_at).toLocaleString()}.`,
                        channelId: event.channel_id, type: 'text',
                    });
                    event.reminder_24h_sent = true;
                    await event.save();
                }
                if (!event.reminder_1h_sent && diff <= 3600000 && diff > 3600000 - windowMs) {
                    await createMessage({
                        senderId: EVENT_BOT_ID, senderName: 'Event Bot', senderAvatarUrl: '',
                        body: `⏰ Reminder: **${event.title}** starts in 1 hour.`,
                        channelId: event.channel_id, type: 'text',
                    });
                    event.reminder_1h_sent = true;
                    await event.save();
                }
            } catch (e) {
                console.error('[event-reminder] failed for', event.id, e.message);
            }
        }
    } catch (e) {
        console.error('[event-reminder-sweep]', e.message);
    }
}
setInterval(sendEventReminders, 60000);

// --- Birthday Bot (Slack BirthdayBot equivalent) ---

/** Once a day, bundled into one post (Confetti-Bot style) rather than one
 *  message per person, so a shared birthday doesn't spam the channel.
 *  Guarded by Workspace.last_birthday_run_date so a restart within the
 *  same minute can't double-post the same morning. */
async function sendBirthdayAnnouncements() {
    try {
        const now = new Date();
        if (now.getHours() !== 9 || now.getMinutes() !== 0) return;
        const today = now.toISOString().slice(0, 10);
        const workspaces = await Workspace.findAll({ where: { birthday_channel_id: { [Op.ne]: null } } });
        for (const ws of workspaces) {
            if (ws.last_birthday_run_date === today) continue;
            ws.last_birthday_run_date = today;
            await ws.save();
            try {
                const mmdd = `${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                const celebrants = await User.findAll({ where: { birthday: mmdd, is_active: true } });
                if (!celebrants.length) continue;
                const channel = await Channel.findByPk(ws.birthday_channel_id, { attributes: ['id', 'is_active'] });
                if (!channel || channel.is_active === false) continue;
                await ensureBotMembership(channel.id, BIRTHDAY_BOT_ID);
                const names = celebrants.map((u) => u.name).filter(Boolean);
                const body = names.length === 1
                    ? `🎂 Happy Birthday, ${names[0]}! 🎉`
                    : `🎂 Happy Birthday to ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}! 🎉`;
                await createMessage({
                    senderId: BIRTHDAY_BOT_ID, senderName: 'Birthday Bot', senderAvatarUrl: '',
                    body, channelId: channel.id, type: 'text',
                });
            } catch (e) {
                console.error('[birthday-sweep] failed for workspace', ws.id, e.message);
            }
        }
    } catch (e) {
        console.error('[birthday-sweep]', e.message);
    }
}
setInterval(sendBirthdayAnnouncements, 60000);

/**
 * Same story as reactions above: the Android app has called DELETE on this
 * route since it shipped, and it has always 404'd — never implemented here.
 */
// "Edit/delete own messages (usually within time limit)" for regular users.
const SELF_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Who may act on someone else's message here: a global admin always can; a
 * channel's own admin can within that one channel (never in a DM — there is
 * no "admin" role in a two-person conversation, just its participants).
 */
async function canModerateContainer(user, containerId) {
    if (isGroupAdmin(user)) return true;
    if (!containerId || containerId.includes('_')) return false;
    const member = await ChannelMember.findOne({ where: { channelId: containerId, userId: user.id } });
    return !!member && member.role === 'admin';
}

app.delete('/api/messages/:id', auth.requireAuth, async (req, res) => {
    try {
        const msg = await Message.findByPk(req.params.id);
        if (!msg || msg.deleted_at) return res.status(404).json({ error: 'not_found', message: 'Message not found' });
        const containerId = msg.channelId || msg.dm_id;

        const isAuthor = msg.senderId === req.user.id;
        const moderator = !isAuthor && (await canModerateContainer(req.user, containerId));
        if (!isAuthor && !moderator) {
            return res.status(403).json({ error: 'forbidden', message: 'Only the author, a channel admin, or a workspace admin can delete this message' });
        }
        // The time window is the *author's own* grace period, not a limit on
        // moderators acting on someone else's message.
        if (isAuthor && !isGroupAdmin(req.user) && Date.now() - Number(msg.timestamp) > SELF_EDIT_WINDOW_MS) {
            return res.status(403).json({ error: 'forbidden', message: 'This message is too old to delete yourself — ask a channel admin' });
        }

        // Soft delete: "View deleted messages" (superadmin) needs the row to
        // still exist. Every other read path filters deleted_at IS NULL.
        msg.deleted_at = new Date();
        await msg.save();
        if (!isAuthor) await logAudit(req.user, 'message.deleted', 'message', msg.id, `by ${moderator ? 'moderator' : 'admin'} in ${containerId}`);
        // No dedicated "deleted" realtime event exists on any client yet — the
        // next poll (web's 20s fallback, mobile's 3s) picks up the removal
        // since GET /api/messages filters deleted rows out.
        res.json({ success: true, id: req.params.id, container_id: containerId });
    } catch (e) {
        console.error('[DELETE-MESSAGE-ERROR]', e);
        res.status(500).json(e);
    }
});

/** "Delete for me" — see HiddenMessage above. */
app.post('/api/messages/:id/hide', auth.requireAuth, async (req, res) => {
    try {
        const msg = await Message.findByPk(req.params.id);
        if (!msg) return res.status(404).json({ error: 'not_found' });
        const containerId = msg.channelId || msg.dm_id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        await HiddenMessage.findOrCreate({ where: { user_id: req.user.id, message_id: msg.id } });
        res.json({ success: true, id: req.params.id, container_id: containerId });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/api/mentions/:userId', auth.requireAuth, async (req, res) => {
    try {
        // :userId ignored — your mentions are yours.
        const mentions = await Mention.findAll({ where: { mentioned_user_id: req.user.id }, order: [['createdAt', 'DESC']] });
        const results = await Promise.all(mentions.map(async (m) => {
            const msg = await Message.findByPk(m.message_id);
            if (!msg) return null;
            let sourceName = 'Channel';
            if (m.source_channel_id && m.source_channel_id.includes('_')) sourceName = 'Direct Message';
            else if (m.source_channel_id && m.source_channel_id !== 'STATUS') {
                const ch = await Channel.findByPk(m.source_channel_id);
                if (ch) sourceName = `#${ch.name}`;
            }
            return {
                id: m.id, message_id: m.message_id, sender_id: msg.senderId, sender_name: msg.senderName,
                text: msg.body, sent_at: msg.timestamp, channel_id: m.source_channel_id, channel_name: sourceName, is_read: m.is_read
            };
        }));
        res.json(results.filter(r => r !== null));
    } catch (e) {
        console.error('[mentions] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

app.post('/api/mentions/read-all', auth.requireAuth, async (req, res) => {
    try {
        const { containerId } = req.body;
        await Mention.update({ is_read: true }, { where: { mentioned_user_id: req.user.id, source_channel_id: containerId } });
        res.json({ success: true });
    } catch (e) { res.status(500).json(e); }
});

app.post('/api/mentions/:id/read', auth.requireAuth, async (req, res) => {
    try {
        const mention = await Mention.findByPk(req.params.id);
        if (mention && mention.mentioned_user_id !== req.user.id) {
            return res.status(403).json({ error: 'forbidden', message: 'Not your mention' });
        }
        if (mention) { mention.is_read = true; await mention.save(); }
        res.json({ success: true });
    } catch (e) { res.status(500).json(e); }
});

// THREADS
//
// A thread's root is any Message that at least one other message points at
// via parent_message_id; replying to a reply still points at the same root
// (see createMessage), so a thread is always flat — no nested sub-threads.
// Replies keep posting into the main channel timeline exactly as before
// (unchanged behavior for the existing quote-reply feature); this only adds
// a real "list of threads I'm part of" on top of that same data.

/** Threads I'm part of — I sent the root, or I sent a reply in it. */
app.get('/api/threads', auth.requireAuth, async (req, res) => {
    try {
        const userId = req.user.id;
        const repliedIn = await Message.findAll({
            where: { senderId: userId, parent_message_id: { [Op.ne]: null } },
            attributes: ['parent_message_id'],
        });
        const ownRoots = await Message.findAll({
            where: { senderId: userId, thread_reply_count: { [Op.gt]: 0 } },
            attributes: ['id'],
        });
        const threadIds = [...new Set([
            ...repliedIn.map((m) => m.parent_message_id),
            ...ownRoots.map((m) => m.id),
        ])];
        if (!threadIds.length) return res.json([]);

        const roots = await Message.findAll({ where: { id: { [Op.in]: threadIds } } });
        const reads = await ThreadRead.findAll({ where: { user_id: userId, parent_message_id: { [Op.in]: threadIds } } });
        const readAt = new Map(reads.map((r) => [r.parent_message_id, r.last_read_at]));

        const results = await Promise.all(roots.map(async (root) => {
            const containerId = root.channelId || root.dm_id;
            // A channel left, or a channel that got deactivated, drops out
            // of the list rather than showing a thread the user can no
            // longer actually open.
            if (!(await canAccessContainer(userId, containerId, req.user))) return null;

            const lastReply = await Message.findOne({
                where: { parent_message_id: root.id },
                order: [['timestamp', 'DESC']],
            });
            const since = readAt.get(root.id);
            const hasUnread = !!lastReply && lastReply.senderId !== userId
                && (!since || Number(lastReply.timestamp) > since.getTime());

            let channelName = null;
            if (containerId && !containerId.includes('_')) {
                channelName = (await Channel.findByPk(containerId, { attributes: ['name'] }))?.name || null;
            }
            return {
                parent_message_id: root.id,
                container_id: containerId,
                channel_name: channelName,
                is_dm: !!(containerId && containerId.includes('_')),
                root_sender_name: root.senderName,
                root_text: root.body,
                root_sent_at: Number(root.timestamp),
                reply_count: root.thread_reply_count,
                last_reply: lastReply ? {
                    sender_name: lastReply.senderName,
                    text: lastReply.body,
                    sent_at: Number(lastReply.timestamp),
                } : null,
                has_unread: hasUnread,
            };
        }));
        res.json(
            results
                .filter((r) => r !== null)
                .sort((a, b) => (b.last_reply?.sent_at || b.root_sent_at) - (a.last_reply?.sent_at || a.root_sent_at))
        );
    } catch (e) {
        console.error('[threads] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** One thread's full history — the root plus every reply, oldest first. */
app.get('/api/threads/:parentId', auth.requireAuth, async (req, res) => {
    try {
        const root = await Message.findByPk(req.params.parentId);
        if (!root) return res.status(404).json({ error: 'not_found' });
        const containerId = root.channelId || root.dm_id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const replies = await Message.findAll({
            where: { parent_message_id: root.id, deleted_at: null },
            order: [['timestamp', 'ASC']],
        });
        res.json({
            root: await serializeMessage(root, req.user.id),
            replies: await Promise.all(replies.map((m) => serializeMessage(m, req.user.id))),
        });
    } catch (e) {
        console.error('[thread-detail] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Marks a thread read up to now — clears its unread state for this user only. */
app.post('/api/threads/:parentId/read', auth.requireAuth, async (req, res) => {
    try {
        await ThreadRead.upsert({ parent_message_id: req.params.parentId, user_id: req.user.id, last_read_at: new Date() });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// --- Link unfurling ---
//
// Any signed-in user can trigger this just by typing a URL into a message —
// a much wider attack surface than the Apps platform's admin-registered
// webhooks, so this gets real SSRF protection: resolve the hostname and
// reject private/loopback/link-local ranges (closes the "fetch my own
// internal service" and cloud-metadata-endpoint classes of attack), and
// never follow a redirect (closes "public URL 302s to an internal one").

const LINK_PREVIEW_CACHE = new Map();   // url -> { data, expiresAt }
const LINK_PREVIEW_TTL_MS = 6 * 60 * 60 * 1000;
const LINK_PREVIEW_MAX_CACHE = 500;

function isPrivateIp(ip) {
    const version = net.isIP(ip);
    if (version === 4) {
        const [a, b] = ip.split('.').map(Number);
        if (a === 127 || a === 10 || a === 0) return true;
        if (a === 169 && b === 254) return true;   // link-local, incl. cloud metadata (169.254.169.254)
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        return false;
    }
    if (version === 6) {
        const lower = ip.toLowerCase();
        if (lower === '::1') return true;
        if (lower.startsWith('fc') || lower.startsWith('fd')) return true;   // unique local
        if (lower.startsWith('fe80')) return true;   // link-local
        return false;
    }
    return true;   // couldn't parse — refuse rather than guess
}

async function isSafeExternalUrl(url) {
    if (!['http:', 'https:'].includes(url.protocol)) return false;
    try {
        const { address } = await dns.lookup(url.hostname);
        return !isPrivateIp(address);
    } catch {
        return false;
    }
}

/** Reads a response body up to a byte cap — a malicious/misconfigured
 *  server could otherwise send gigabytes and exhaust memory. */
async function readCapped(resp, maxBytes) {
    const reader = resp.body?.getReader?.();
    if (!reader) return '';
    const decoder = new TextDecoder();
    let text = '';
    let total = 0;
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) { reader.cancel().catch(() => {}); break; }
        text += decoder.decode(value, { stream: true });
    }
    return text;
}

// A <meta> tag's property/name and content attributes can appear in either
// order in real-world HTML — try both attribute orderings.
const metaTag = (html, key) => {
    const attrFirst = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]+content=["']([^"']*)["']`, 'i'));
    if (attrFirst) return attrFirst[1];
    const contentFirst = html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${key}["']`, 'i'));
    return contentFirst ? contentFirst[1] : null;
};

const decodeEntities = (s) => s
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");

app.get('/api/link-preview', auth.requireAuth, async (req, res) => {
    try {
        let url;
        try { url = new URL(String(req.query.url || '')); } catch { return res.status(400).json({ error: 'bad_request' }); }

        const cached = LINK_PREVIEW_CACHE.get(url.href);
        if (cached && cached.expiresAt > Date.now()) return res.json(cached.data);

        if (!(await isSafeExternalUrl(url))) return res.json({});

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);
        let resp;
        try {
            resp = await fetch(url.href, {
                redirect: 'manual',   // never follow — see comment above
                signal: controller.signal,
                headers: { 'User-Agent': "Mozilla/5.0 (compatible; LetsConnectLinkPreview/1.0)" },
            });
        } finally {
            clearTimeout(timeout);
        }
        if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400) || !resp.ok) {
            const empty = {};
            LINK_PREVIEW_CACHE.set(url.href, { data: empty, expiresAt: Date.now() + LINK_PREVIEW_TTL_MS });
            return res.json(empty);
        }
        const contentType = resp.headers.get('content-type') || '';
        if (!contentType.includes('text/html')) return res.json({});

        const html = await readCapped(resp, 300 * 1024);
        const data = {
            url: url.href,
            site_name: metaTag(html, 'og:site_name') || url.hostname,
            title: decodeEntities(metaTag(html, 'og:title') || html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || url.hostname).trim().slice(0, 200),
            description: decodeEntities(metaTag(html, 'og:description') || metaTag(html, 'description') || '').trim().slice(0, 300) || null,
            image: metaTag(html, 'og:image') || null,
        };

        if (LINK_PREVIEW_CACHE.size >= LINK_PREVIEW_MAX_CACHE) {
            LINK_PREVIEW_CACHE.delete(LINK_PREVIEW_CACHE.keys().next().value);
        }
        LINK_PREVIEW_CACHE.set(url.href, { data, expiresAt: Date.now() + LINK_PREVIEW_TTL_MS });
        res.json(data);
    } catch (e) {
        res.json({});   // a broken/unreachable link is not an error the client needs to see
    }
});

// --- CU AI (floating-bubble assistant) ---
//
// Self-hosted (CUTM's own Qwen/Ollama server). The gateway's own developer
// only ever demonstrated ONE working shape — Ollama's native /api/generate
// (single prompt, not a messages array) — and our own logs confirm
// /v1/chat/completions 404s on their box, so an OpenAI-compatible /v1
// surface either isn't actually exposed there or lives at a different path
// than documented. Rather than hardcode a guess that's already been wrong
// twice, this detects which shape to speak from the base URL itself:
//   ends in /generate                        -> Ollama-native
//   anything else (bare host, /v1, etc.)      -> OpenAI-compatible /v1
//   AI_TEXT_BASE_URL    e.g. http://192.168.5.200/api/generate (native)
//                        or  http://192.168.5.200/v1            (OpenAI-style)
//   AI_TEXT_MODEL       e.g. mistral:7b
//   AI_TEXT_API_KEY     sent as "Authorization: Bearer <key>", if set
//   AI_IMAGE_BASE_URL / AI_IMAGE_MODEL / AI_IMAGE_API_KEY — same idea
// Written defensively against a small, weakly-instruction-following local
// model (mistral:7b) that was found to recite a canned feature list on
// almost every reply, ignoring the actual question — including after being
// told directly to stop. Explicit, repeated "answer THIS question" and "do
// not list features unless asked" framing measurably cuts that down; it's
// not a guarantee with a 7B model, but it's the one lever we have without
// switching models.
const AI_SYSTEM_PROMPT = "You are CU AI, a helpful assistant built into Let's Connect, a university messaging app. Answer the user's most recent message directly and specifically — never repeat an introduction, a greeting, or a list of app features unless the user explicitly asks what you can do or what the app's features are. Do not restate earlier replies. Keep answers short and to the point.";
const AI_HISTORY_LIMIT = 20;

function aiHeaders(apiKey) {
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    return headers;
}

function isOllamaNative(baseUrl) {
    return /\/(generate|api\/generate)\/?$/i.test(baseUrl);
}

// Base URLs may or may not already end in /v1 or a trailing slash —
// normalize so `${aiEndpoint(base, 'chat/completions')}` never ends up
// with a doubled or missing slash.
function aiEndpoint(baseUrl, suffix) {
    return `${baseUrl.replace(/\/+$/, '')}/${suffix}`;
}

app.get('/api/ai/messages', auth.requireAuth, async (req, res) => {
    try {
        const rows = await AiMessage.findAll({
            where: { user_id: req.user.id },
            order: [['createdAt', 'ASC']],
            limit: 200,
        });
        res.json(rows.map((r) => ({ id: r.id, role: r.role, text: r.text, image_url: r.image_url, created_at: r.createdAt })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/ai/messages', auth.requireAuth, async (req, res) => {
    const baseUrl = process.env.AI_TEXT_BASE_URL;
    const model = process.env.AI_TEXT_MODEL;
    if (!baseUrl || !model) {
        return res.status(503).json({ error: 'not_configured', message: 'AI_TEXT_BASE_URL and AI_TEXT_MODEL must be set.' });
    }

    const text = (req.body.text || '').trim().slice(0, 4000);
    if (!text) return res.status(400).json({ error: 'bad_request', message: 'text is required' });

    try {
        await AiMessage.create({ user_id: req.user.id, role: 'user', text });

        const recent = await AiMessage.findAll({
            where: { user_id: req.user.id },
            order: [['createdAt', 'DESC']],
            limit: AI_HISTORY_LIMIT,
        });
        const ordered = recent.reverse();
        const native = isOllamaNative(baseUrl);

        let endpoint, body;
        if (native) {
            // Ollama's /api/generate takes one prompt string, not a
            // messages array — recent turns flattened into a transcript.
            // A short window (not the full AI_HISTORY_LIMIT) and an
            // explicit trailing cue, both specifically to stop the model
            // from drifting back into repeating its own earlier replies
            // the longer a flattened transcript gets.
            const transcript = ordered.slice(-8).map((r) => `${r.role === 'user' ? 'User' : 'Assistant'}: ${r.text}`).join('\n');
            endpoint = baseUrl;
            body = {
                model,
                prompt: `${transcript}\n\nReply only to the User's last message above. Do not repeat anything Assistant already said.\nAssistant:`,
                system: AI_SYSTEM_PROMPT,
                stream: false,
            };
        } else {
            endpoint = aiEndpoint(baseUrl, 'chat/completions');
            body = {
                model,
                messages: [{ role: 'system', content: AI_SYSTEM_PROMPT }, ...ordered.map((r) => ({ role: r.role === 'user' ? 'user' : 'assistant', content: r.text }))],
                stream: false,
            };
        }

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 60000);
        let reply;
        try {
            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: aiHeaders(process.env.AI_TEXT_API_KEY),
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!resp.ok) {
                const detail = await resp.text().catch(() => '');
                console.error('[cu-ai] text API error', resp.status, detail.slice(0, 500));
                return res.status(502).json({ error: 'ai_unavailable', message: 'CU AI could not reply — please try again.' });
            }
            const data = await resp.json();
            reply = (data.response || data.choices?.[0]?.message?.content || '').trim() || "Sorry, I didn't catch that — could you try again?";
        } finally {
            clearTimeout(timeout);
        }

        const assistantRow = await AiMessage.create({ user_id: req.user.id, role: 'assistant', text: reply });
        res.json({ id: assistantRow.id, role: 'assistant', text: reply, created_at: assistantRow.createdAt });
    } catch (e) {
        // fetch() wraps the real DNS/connection/TLS error in a generic
        // "fetch failed" — e.cause carries the actual underlying error
        // (ENOTFOUND, ECONNREFUSED, certificate, etc.), which e.message
        // alone was hiding.
        console.error('[cu-ai]', e.message, e.cause || '');
        res.status(500).json({ error: 'server_error' });
    }
});

// The response shape of this particular internal wrapper isn't documented
// anywhere we have access to, so this tries every field name a Stable-
// Diffusion-style wrapper commonly uses (base64 image, a hosted URL, or an
// images[] array), saving a base64 reply into our own /uploads the same
// way any other attachment is stored.
async function saveAiImageResponse(data) {
    const base64 = data.image || data.images?.[0] || data.b64_json || data.data?.[0]?.b64_json;
    const hostedUrl = data.url || data.image_url || data.data?.[0]?.url;
    if (base64) {
        const buf = Buffer.from(base64.replace(/^data:image\/\w+;base64,/, ''), 'base64');
        const filename = `${Date.now()}-cuai-${crypto.randomBytes(6).toString('hex')}.png`;
        await fs.promises.writeFile(path.join(uploadDir, filename), buf);
        return `/uploads/${filename}`;
    }
    if (hostedUrl) return hostedUrl;
    console.error('[cu-ai] image response had no recognizable image field. Keys:', Object.keys(data));
    return null;
}

/** "Generate an image" — a separate action from plain chat, since it hits
 *  a different model/endpoint entirely. */
app.post('/api/ai/image', auth.requireAuth, async (req, res) => {
    const baseUrl = process.env.AI_IMAGE_BASE_URL;
    const model = process.env.AI_IMAGE_MODEL;
    if (!baseUrl || !model) {
        return res.status(503).json({ error: 'not_configured', message: 'AI_IMAGE_BASE_URL and AI_IMAGE_MODEL must be set.' });
    }

    const prompt = (req.body.prompt || '').trim().slice(0, 1000);
    if (!prompt) return res.status(400).json({ error: 'bad_request', message: 'prompt is required' });

    try {
        await AiMessage.create({ user_id: req.user.id, role: 'user', text: `🎨 ${prompt}` });

        const native = isOllamaNative(baseUrl);
        const endpoint = native ? baseUrl : aiEndpoint(baseUrl, 'images/generations');
        const body = native ? { model, prompt, stream: false } : { model, prompt, n: 1 };

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 90000);
        let imageUrl;
        try {
            const resp = await fetch(endpoint, {
                method: 'POST',
                headers: aiHeaders(process.env.AI_IMAGE_API_KEY),
                body: JSON.stringify(body),
                signal: controller.signal,
            });
            if (!resp.ok) {
                const detail = await resp.text().catch(() => '');
                console.error('[cu-ai] image API error', resp.status, detail.slice(0, 500));
                return res.status(502).json({ error: 'ai_unavailable', message: 'CU AI could not generate that image — please try again.' });
            }
            const data = await resp.json();
            imageUrl = await saveAiImageResponse(data);
            if (!imageUrl) {
                return res.status(502).json({ error: 'ai_unavailable', message: "CU AI's image response wasn't in a format I recognize." });
            }
        } finally {
            clearTimeout(timeout);
        }

        const assistantRow = await AiMessage.create({ user_id: req.user.id, role: 'assistant', text: 'Here you go:', image_url: imageUrl });
        res.json({ id: assistantRow.id, role: 'assistant', text: assistantRow.text, image_url: imageUrl, created_at: assistantRow.createdAt });
    } catch (e) {
        console.error('[cu-ai]', e.message, e.cause || '');
        res.status(500).json({ error: 'server_error' });
    }
});

/** "Edit this image" — image-to-image, via the OpenAI-compatible
 *  /v1/images/edits endpoint (multipart: the source image file + a prompt
 *  describing the change). The source has to be one of our own /uploads
 *  files (either a previous CU AI generation or something the user sent
 *  CU AI), never an arbitrary URL. */
app.post('/api/ai/image/edit', auth.requireAuth, async (req, res) => {
    const baseUrl = process.env.AI_IMAGE_BASE_URL;
    const model = process.env.AI_IMAGE_MODEL;
    if (!baseUrl || !model) {
        return res.status(503).json({ error: 'not_configured', message: 'AI_IMAGE_BASE_URL and AI_IMAGE_MODEL must be set.' });
    }

    const prompt = (req.body.prompt || '').trim().slice(0, 1000);
    const sourceUrl = (req.body.source_image_url || '').trim();
    if (!prompt) return res.status(400).json({ error: 'bad_request', message: 'prompt is required' });
    if (!sourceUrl.startsWith('/uploads/')) {
        return res.status(400).json({ error: 'bad_request', message: 'source_image_url must point at an uploaded image' });
    }
    const sourcePath = path.join(uploadDir, path.basename(sourceUrl));
    if (!fs.existsSync(sourcePath)) {
        return res.status(404).json({ error: 'not_found', message: 'That image is no longer available to edit.' });
    }
    // Ollama-native has no standard image-editing endpoint — only the
    // OpenAI-compatible /v1/images/edits shape is attempted here, and even
    // that one has never been confirmed to exist on this particular
    // gateway (unlike /api/generate, which the CU AI team proved works).
    if (isOllamaNative(baseUrl)) {
        return res.status(501).json({ error: 'not_supported', message: "CU AI's image editing isn't available on this server yet — ask the CU AI team whether their gateway supports image-to-image editing." });
    }

    try {
        await AiMessage.create({ user_id: req.user.id, role: 'user', text: `✏️ ${prompt}` });

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 90000);
        let imageUrl;
        try {
            const buf = await fs.promises.readFile(sourcePath);
            const form = new FormData();
            form.append('model', model);
            form.append('prompt', prompt);
            form.append('image', new Blob([buf], { type: 'image/png' }), 'source.png');
            const headers = {};
            const apiKey = process.env.AI_IMAGE_API_KEY;
            if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
            const resp = await fetch(aiEndpoint(baseUrl, 'images/edits'), {
                method: 'POST',
                headers,
                body: form,
                signal: controller.signal,
            });
            if (!resp.ok) {
                const detail = await resp.text().catch(() => '');
                console.error('[cu-ai] image edit API error', resp.status, detail.slice(0, 500));
                return res.status(502).json({ error: 'ai_unavailable', message: resp.status === 404 ? "CU AI's gateway doesn't support image editing — ask the CU AI team to add an /images/edits endpoint." : "CU AI couldn't edit that image — please try again." });
            }
            const data = await resp.json();
            imageUrl = await saveAiImageResponse(data);
            if (!imageUrl) {
                return res.status(502).json({ error: 'ai_unavailable', message: "CU AI's image response wasn't in a format I recognize." });
            }
        } finally {
            clearTimeout(timeout);
        }

        const assistantRow = await AiMessage.create({ user_id: req.user.id, role: 'assistant', text: 'Here’s the edit:', image_url: imageUrl });
        res.json({ id: assistantRow.id, role: 'assistant', text: assistantRow.text, image_url: imageUrl, created_at: assistantRow.createdAt });
    } catch (e) {
        console.error('[cu-ai]', e.message, e.cause || '');
        res.status(500).json({ error: 'server_error' });
    }
});

app.delete('/api/ai/messages', auth.requireAuth, async (req, res) => {
    try {
        await AiMessage.destroy({ where: { user_id: req.user.id } });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// --- GIF picker (Giphy proxy) ---
//
// The API key never reaches the client — a web bundle is public, and an
// APK is trivially decompiled, so it stays server-side in GIPHY_API_KEY
// and every request is proxied through here instead.
const GIPHY_BASE = 'https://api.giphy.com/v1/gifs';

async function giphyRequest(res, path, params) {
    const key = process.env.GIPHY_API_KEY;
    if (!key) return res.status(503).json({ error: 'not_configured', message: 'GIPHY_API_KEY is not set.' });
    const url = new URL(`${GIPHY_BASE}/${path}`);
    url.searchParams.set('api_key', key);
    url.searchParams.set('limit', '24');
    url.searchParams.set('rating', 'g');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
        const resp = await fetch(url.href, { signal: controller.signal });
        if (!resp.ok) return res.json({ results: [] });
        const data = await resp.json();
        res.json({
            results: (data.data || []).map((g) => ({
                id: g.id,
                title: g.title || 'GIF',
                preview_url: g.images?.fixed_width_small?.url || g.images?.fixed_width?.url,
                url: g.images?.fixed_width?.url || g.images?.original?.url,
                width: Number(g.images?.fixed_width?.width) || undefined,
                height: Number(g.images?.fixed_width?.height) || undefined,
            })),
        });
    } catch (e) {
        res.json({ results: [] });
    } finally {
        clearTimeout(timeout);
    }
}

app.get('/api/gifs/trending', auth.requireAuth, (req, res) => giphyRequest(res, 'trending', {}));
app.get('/api/gifs/search', auth.requireAuth, (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 100);
    if (!q) return giphyRequest(res, 'trending', {});
    return giphyRequest(res, 'search', { q });
});

// --- Canvas (one pinned doc per channel) ---

/** Null, not 404, when no canvas exists yet — "not created" is a normal
 *  state for a channel, not an error. */
app.get('/api/channels/:channelId/canvas', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.status(403).json({ error: 'forbidden' });
        const canvas = await Canvas.findOne({ where: { channel_id: req.params.channelId } });
        res.json(canvas || null);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/:channelId/canvas', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.status(403).json({ error: 'forbidden' });
        const existing = await Canvas.findOne({ where: { channel_id: req.params.channelId } });
        if (existing) return res.json(existing);   // idempotent — a double-click "Create" isn't an error
        const canvas = await Canvas.create({
            channel_id: req.params.channelId,
            title: String(req.body.title || 'Untitled canvas').slice(0, 255),
            body: String(req.body.body || ''),
            created_by: req.user.id, updated_by: req.user.id,
        });
        res.json(canvas);
    } catch (e) { console.error('[canvas-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/canvas/:id', auth.requireAuth, async (req, res) => {
    try {
        const canvas = await Canvas.findByPk(req.params.id);
        if (!canvas) return res.status(404).json({ error: 'not_found' });
        if (!(await canViewChannel(req.user.id, canvas.channel_id, req.user))) return res.status(403).json({ error: 'forbidden' });
        if (req.body.title !== undefined) canvas.title = String(req.body.title).slice(0, 255) || canvas.title;
        if (req.body.body !== undefined) canvas.body = String(req.body.body);
        canvas.updated_by = req.user.id;
        await canvas.save();
        res.json(canvas);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/canvas/:id', auth.requireAuth, async (req, res) => {
    try {
        const canvas = await Canvas.findByPk(req.params.id);
        if (!canvas) return res.status(404).json({ error: 'not_found' });
        // Deleting the shared channel doc is a bigger action than editing it —
        // same bar as deleting a channel: a channel admin or workspace admin.
        const membership = await ChannelMember.findOne({ where: { channelId: canvas.channel_id, userId: req.user.id } });
        if (!isGroupAdmin(req.user) && membership?.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
        await canvas.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// --- Lists platform (Slack Lists equivalent) — Phase 1 ---
//
// A List belongs to one channel; access is exactly channel-membership,
// reusing canViewChannel rather than inventing a separate permission model.

const LIST_FIELD_TYPES = ['text', 'long_text', 'select', 'multi_select', 'status', 'priority', 'date', 'assignee', 'checkbox', 'number'];
const LIST_OPTION_TYPES = ['select', 'multi_select', 'status', 'priority'];

app.get('/api/channels/:channelId/lists', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.json([]);
        const lists = await List.findAll({ where: { channel_id: req.params.channelId }, order: [['createdAt', 'ASC']] });
        const counts = await Promise.all(lists.map((l) => ListItem.count({ where: { list_id: l.id } })));
        res.json(lists.map((l, i) => ({ ...l.get({ plain: true }), item_count: counts[i] })));
    } catch (e) { console.error('[lists-index]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/:channelId/lists', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.channelId, req.user))) return res.status(403).json({ error: 'forbidden' });
        const name = String(req.body.name || '').trim();
        if (!name) return res.status(400).json({ error: 'bad_request', message: 'name required' });
        const list = await List.create({
            channel_id: req.params.channelId, name, icon: req.body.icon || '📋', created_by: req.user.id,
        });
        // Every list starts with one title field — the item's display name —
        // so a brand-new list is immediately usable, not an empty shell.
        await ListField.create({ list_id: list.id, name: 'Name', type: 'text', position: 0, is_title_field: true });
        await logAudit(req.user, 'list.created', 'list', list.id, list.name);
        res.json(list);
    } catch (e) { console.error('[lists-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

async function loadListWithAccess(listId, userId, user) {
    const list = await List.findByPk(listId);
    if (!list) return { error: 404 };
    if (!(await canViewChannel(userId, list.channel_id, user))) return { error: 403 };
    return { list };
}

app.get('/api/lists/:id', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const fields = await ListField.findAll({ where: { list_id: list.id }, order: [['position', 'ASC']] });
        const items = await ListItem.findAll({ where: { list_id: list.id }, order: [['position', 'ASC'], ['createdAt', 'ASC']] });
        // One grouped count query rather than one query per item/card.
        const counts = items.length
            ? await ListItemComment.findAll({
                where: { list_item_id: { [Op.in]: items.map((i) => i.id) } },
                attributes: ['list_item_id', [sequelize.fn('COUNT', sequelize.col('id')), 'count']],
                group: ['list_item_id'],
                raw: true,
            })
            : [];
        const countByItem = new Map(counts.map((c) => [c.list_item_id, Number(c.count)]));
        res.json({
            list, fields,
            items: items.map((it) => ({ ...it.get({ plain: true }), comment_count: countByItem.get(it.id) || 0 })),
        });
    } catch (e) { console.error('[lists-detail]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/lists/:id', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        if (req.body.name !== undefined) list.name = String(req.body.name).trim() || list.name;
        if (req.body.icon !== undefined) list.icon = req.body.icon;
        await list.save();
        res.json(list);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/lists/:id', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const itemIds = (await ListItem.findAll({ where: { list_id: list.id }, attributes: ['id'] })).map((i) => i.id);
        if (itemIds.length) await ListItemComment.destroy({ where: { list_item_id: { [Op.in]: itemIds } } });
        await ListItem.destroy({ where: { list_id: list.id } });
        await ListField.destroy({ where: { list_id: list.id } });
        await logAudit(req.user, 'list.deleted', 'list', list.id, list.name);
        await list.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/lists/:id/fields', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const name = String(req.body.name || '').trim();
        const type = LIST_FIELD_TYPES.includes(req.body.type) ? req.body.type : 'text';
        if (!name) return res.status(400).json({ error: 'bad_request', message: 'name required' });
        const maxPos = await ListField.max('position', { where: { list_id: list.id } });
        const field = await ListField.create({
            list_id: list.id, name, type,
            options: normalizeFieldOptions(req.body.options),
            position: (Number.isFinite(maxPos) ? maxPos : -1) + 1,
        });
        res.json(field);
    } catch (e) { console.error('[lists-field-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/** select/status/priority options: [{id,label,color}]. Client may send bare
 *  strings ("Todo") — normalized into the full shape server-side so every
 *  reader can rely on the same structure. */
function normalizeFieldOptions(raw) {
    if (!Array.isArray(raw)) return [];
    const palette = ['#64748b', '#2563eb', '#16a34a', '#d97706', '#dc2626', '#9333ea', '#0891b2'];
    return raw.slice(0, 30).map((o, i) => {
        if (typeof o === 'string') return { id: `opt_${i}_${Date.now().toString(36)}`, label: o.slice(0, 60), color: palette[i % palette.length] };
        return {
            id: o.id || `opt_${i}_${Date.now().toString(36)}`,
            label: String(o.label || '').slice(0, 60),
            color: typeof o.color === 'string' ? o.color : palette[i % palette.length],
        };
    }).filter((o) => o.label);
}

app.put('/api/fields/:id', auth.requireAuth, async (req, res) => {
    try {
        const field = await ListField.findByPk(req.params.id);
        if (!field) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(field.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        if (req.body.name !== undefined) field.name = String(req.body.name).trim() || field.name;
        if (req.body.options !== undefined) field.options = normalizeFieldOptions(req.body.options);
        await field.save();
        res.json(field);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/fields/:id', auth.requireAuth, async (req, res) => {
    try {
        const field = await ListField.findByPk(req.params.id);
        if (!field) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(field.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        if (field.is_title_field) return res.status(400).json({ error: 'bad_request', message: "The title field can't be removed." });
        // Strip this field's key from every item's sparse values object —
        // otherwise a deleted-then-recreated field with the same random id
        // would never collide, but stale orphaned data would sit forever.
        const items = await ListItem.findAll({ where: { list_id: field.list_id } });
        for (const item of items) {
            if (item.values && field.id in item.values) {
                const { [field.id]: _drop, ...rest } = item.values;
                item.values = rest;
                await item.save();
            }
        }
        await field.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/lists/:id/fields/reorder', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const order = Array.isArray(req.body.order) ? req.body.order : [];
        await Promise.all(order.map((fieldId, i) =>
            ListField.update({ position: i }, { where: { id: fieldId, list_id: list.id } })
        ));
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/lists/:id/items', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        let parent_item_id = null;
        if (req.body.parent_item_id) {
            const parent = await ListItem.findOne({ where: { id: req.body.parent_item_id, list_id: list.id } });
            if (!parent) return res.status(400).json({ error: 'bad_request', message: 'Unknown parent item' });
            // One level of nesting only — a subtask of a subtask just attaches
            // to that subtask's own parent instead of silently failing.
            parent_item_id = parent.parent_item_id || parent.id;
        }
        const maxPos = await ListItem.max('position', { where: { list_id: list.id, parent_item_id } });
        const item = await ListItem.create({
            list_id: list.id, values: req.body.values || {}, created_by: req.user.id, parent_item_id,
            position: (Number.isFinite(maxPos) ? maxPos : -1) + 1,
        });
        res.json(item);
    } catch (e) { console.error('[lists-item-create]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Convert to list item" — one click from a message's action menu. Server
 * resolves the list's title field itself (rather than making the client
 * fetch the list just to find it) so the client only ever needs the list
 * id and the message id.
 */
app.post('/api/lists/:id/items/from-message', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const msg = await Message.findByPk(req.body.message_id);
        if (!msg) return res.status(404).json({ error: 'not_found', message: 'Message not found' });
        // Defense in depth: the list's own access check above only proves
        // the caller can see the list's channel, not necessarily this
        // specific message's container (matters once DMs can hold lists too).
        if (!(await canAccessContainer(req.user.id, msg.channelId || msg.dm_id, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const titleField = await ListField.findOne({ where: { list_id: list.id, is_title_field: true } });
        const maxPos = await ListItem.max('position', { where: { list_id: list.id, parent_item_id: null } });
        const item = await ListItem.create({
            list_id: list.id,
            values: titleField ? { [titleField.id]: (msg.body || 'Attachment').slice(0, 500) } : {},
            source_message_id: msg.id,
            created_by: req.user.id,
            position: (Number.isFinite(maxPos) ? maxPos : -1) + 1,
        });
        res.json(item);
    } catch (e) { console.error('[lists-item-from-message]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/items/:id', auth.requireAuth, async (req, res) => {
    try {
        const item = await ListItem.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(item.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        if (req.body.values !== undefined) item.values = { ...item.values, ...req.body.values };
        await item.save();
        res.json(item);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/items/:id', auth.requireAuth, async (req, res) => {
    try {
        const item = await ListItem.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(item.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        // Deleting a parent takes its subtasks with it — an orphaned subtask
        // pointing at a gone parent has nowhere to render.
        const subtaskIds = (await ListItem.findAll({ where: { parent_item_id: item.id }, attributes: ['id'] })).map((i) => i.id);
        await ListItemComment.destroy({ where: { list_item_id: { [Op.in]: [item.id, ...subtaskIds] } } });
        await ListItem.destroy({ where: { parent_item_id: item.id } });
        await item.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/lists/:id/items/reorder', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const order = Array.isArray(req.body.order) ? req.body.order : [];
        await Promise.all(order.map((itemId, i) =>
            ListItem.update({ position: i }, { where: { id: itemId, list_id: list.id } })
        ));
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Every item's "dedicated thread" — a flat, oldest-first comment list. */
app.get('/api/items/:id/comments', auth.requireAuth, async (req, res) => {
    try {
        const item = await ListItem.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(item.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const comments = await ListItemComment.findAll({ where: { list_item_id: item.id }, order: [['createdAt', 'ASC']] });
        res.json(comments);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/items/:id/comments', auth.requireAuth, async (req, res) => {
    try {
        const item = await ListItem.findByPk(req.params.id);
        if (!item) return res.status(404).json({ error: 'not_found' });
        const { error } = await loadListWithAccess(item.list_id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const body = String(req.body.body || '').trim();
        if (!body) return res.status(400).json({ error: 'bad_request', message: 'body required' });
        const sender = await User.findByPk(req.user.id);
        const comment = await ListItemComment.create({
            list_item_id: item.id, user_id: req.user.id,
            user_name: sender?.name || req.user.email, user_avatar_url: sender?.avatarUrl || null,
            body: body.slice(0, 4000),
        });
        res.json(comment);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/item-comments/:id', auth.requireAuth, async (req, res) => {
    try {
        const comment = await ListItemComment.findByPk(req.params.id);
        if (!comment) return res.status(404).json({ error: 'not_found' });
        const item = await ListItem.findByPk(comment.list_item_id);
        // Own comment, or a group admin cleaning up — same bar as message deletion elsewhere.
        if (comment.user_id !== req.user.id && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        if (item) {
            const { error } = await loadListWithAccess(item.list_id, req.user.id, req.user);
            if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        }
        await comment.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Coerces a raw CSV cell string into the shape each field type stores.
 *  select/status/priority/multi_select need `field` (its options) to turn
 *  the cell's plain label text into the option id(s) that Cell rendering
 *  actually matches against — without this, an imported dropdown value
 *  would never match any option and would silently render blank. */
function coerceImportValue(type, raw, field) {
    const s = String(raw ?? '').trim();
    if (!s) return undefined;
    if (type === 'checkbox') return ['true', '1', 'yes', 'y', 'done', 'x'].includes(s.toLowerCase());
    if (type === 'number') { const n = Number(s); return Number.isFinite(n) ? n : undefined; }
    if (type === 'multi_select') {
        const ids = s.split(/[,;]/).map((label) => label.trim().toLowerCase())
            .filter(Boolean)
            .map((label) => (field?.options || []).find((o) => o.label.toLowerCase() === label)?.id)
            .filter(Boolean);
        return ids.length ? ids : undefined;
    }
    if (type === 'select' || type === 'status' || type === 'priority') {
        return (field?.options || []).find((o) => o.label.toLowerCase() === s.toLowerCase())?.id;
    }
    return s.slice(0, 2000);
}

/**
 * CSV import, step 2 of 2 — the client parses the CSV and resolves each
 * column to either an existing field or a "create this new field" request
 * (see ListImportModal.jsx); this just persists that decision. Column
 * order in `columns` must match each row's cell order in `rows`.
 */
app.post('/api/lists/:id/import', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const columns = Array.isArray(req.body.columns) ? req.body.columns : [];
        const rows = Array.isArray(req.body.rows) ? req.body.rows.slice(0, 5000) : [];
        if (!columns.length || !rows.length) return res.status(400).json({ error: 'bad_request', message: 'columns and rows required' });

        let maxPos = await ListField.max('position', { where: { list_id: list.id } });
        maxPos = Number.isFinite(maxPos) ? maxPos : -1;
        const fieldIds = [];
        const fieldTypes = [];
        const fieldObjs = [];   // the ListField itself, needed for option-like types to resolve label -> id below
        for (let i = 0; i < columns.length; i++) {
            const col = columns[i];
            if (col.fieldId) {
                const existing = await ListField.findOne({ where: { id: col.fieldId, list_id: list.id } });
                if (!existing) return res.status(400).json({ error: 'bad_request', message: `Unknown fieldId ${col.fieldId}` });
                fieldIds.push(existing.id);
                fieldTypes.push(existing.type);
                fieldObjs.push(existing);
            } else {
                maxPos += 1;
                const type = LIST_FIELD_TYPES.includes(col.type) ? col.type : 'text';
                // A new option-like column has no options yet — derive them
                // from this column's own distinct cell values, otherwise
                // every imported value would fail to match anything.
                let options = normalizeFieldOptions(col.options);
                if (LIST_OPTION_TYPES.includes(type) && !options.length) {
                    const seen = new Set();
                    for (const row of rows) {
                        const raw = String(row[i] ?? '').trim();
                        if (!raw) continue;
                        const labels = type === 'multi_select' ? raw.split(/[,;]/) : [raw];
                        for (const label of labels) { const t = label.trim(); if (t) seen.add(t); }
                    }
                    options = normalizeFieldOptions([...seen]);
                }
                const created = await ListField.create({
                    list_id: list.id, name: String(col.name || 'Column').trim().slice(0, 60) || 'Column',
                    type, options, position: maxPos,
                });
                fieldIds.push(created.id);
                fieldTypes.push(created.type);
                fieldObjs.push(created);
            }
        }

        let itemPos = await ListItem.max('position', { where: { list_id: list.id } });
        itemPos = Number.isFinite(itemPos) ? itemPos : -1;
        const toCreate = rows.map((row) => {
            const values = {};
            fieldIds.forEach((fid, i) => {
                const coerced = coerceImportValue(fieldTypes[i], row[i], fieldObjs[i]);
                if (coerced !== undefined) values[fid] = coerced;
            });
            itemPos += 1;
            return { list_id: list.id, values, created_by: req.user.id, position: itemPos };
        });
        await ListItem.bulkCreate(toCreate);
        await logAudit(req.user, 'list.imported', 'list', list.id, `${toCreate.length} rows`);
        res.json({ success: true, imported: toCreate.length, fields: fieldIds });
    } catch (e) { console.error('[lists-import]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/** One line of CSV, RFC-4180 quoting: any cell containing a comma, quote,
 *  or newline is wrapped in quotes with internal quotes doubled. */
function csvRow(cells) {
    return cells.map((c) => {
        const s = c === null || c === undefined ? '' : String(c);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(',');
}

app.get('/api/lists/:id/export', auth.requireAuth, async (req, res) => {
    try {
        const { list, error } = await loadListWithAccess(req.params.id, req.user.id, req.user);
        if (error) return res.status(error).json({ error: error === 404 ? 'not_found' : 'forbidden' });
        const fields = await ListField.findAll({ where: { list_id: list.id }, order: [['position', 'ASC']] });
        const items = await ListItem.findAll({ where: { list_id: list.id }, order: [['position', 'ASC'], ['createdAt', 'ASC']] });

        // Assignee values are User ids (a real member picker, not free text) —
        // resolve them to display names for the export the same way select/
        // status/priority option ids resolve to their labels.
        const assigneeIds = new Set();
        for (const item of items) {
            for (const f of fields) {
                if (f.type === 'assignee' && item.values?.[f.id]) assigneeIds.add(item.values[f.id]);
            }
        }
        const assigneeUsers = assigneeIds.size ? await User.findAll({ where: { id: { [Op.in]: [...assigneeIds] } }, attributes: ['id', 'name'] }) : [];
        const assigneeName = new Map(assigneeUsers.map((u) => [u.id, u.name]));

        const optionLabel = (field, id) => (field.options || []).find((o) => o.id === id)?.label ?? id;
        const cellText = (field, raw) => {
            if (raw === undefined || raw === null) return '';
            if (field.type === 'checkbox') return raw ? 'true' : 'false';
            if (field.type === 'multi_select') return (Array.isArray(raw) ? raw : []).map((id) => optionLabel(field, id)).join(', ');
            if (field.type === 'select' || field.type === 'status' || field.type === 'priority') return optionLabel(field, raw);
            if (field.type === 'assignee') return assigneeName.get(raw) || String(raw);
            return String(raw);
        };

        const lines = [csvRow(fields.map((f) => f.name))];
        for (const item of items) {
            lines.push(csvRow(fields.map((f) => cellText(f, item.values?.[f.id]))));
        }
        const csv = lines.join('\r\n');
        const filename = `${(list.name || 'list').replace(/[^a-z0-9-_]+/gi, '_')}.csv`;
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send('﻿' + csv);   // BOM so Excel opens UTF-8 correctly
    } catch (e) { console.error('[lists-export]', e.message); res.status(500).json({ error: 'server_error' }); }
});

// STATUS
app.get('/api/status', auth.requireAuth, async (req, res) => {
    try { res.json(await Status.findAll({ order: [['createdAt', 'DESC']] })); } catch (e) { res.json([]); }
});

app.post('/api/status', auth.requireAuth, async (req, res) => {
    try {
        const { type, mediaUrl, caption, mentions } = req.body;
        const poster = await User.findByPk(req.user.id);
        if (!poster) return res.status(401).json({ error: 'unauthorized' });
        const status = await Status.create({
            userId: poster.id, userName: poster.name, type, mediaUrl, caption, mentions: mentions || [],
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });
        if (mentions && Array.isArray(mentions)) {
            for (const uid of mentions) { await Mention.create({ message_id: status.id, mentioned_user_id: uid, source_channel_id: 'STATUS', is_read: false }); }
        }
        res.json(status);
    } catch (e) { res.status(500).json(e); }
});

// USERS
// ?signed_in=true excludes accounts that were only ever pre-provisioned
// (bulk-add, promote-by-email) and have never actually signed in and used
// the app — last_seen_at is set on real API activity, not on creation, so
// it's null for a placeholder row. Used by "New direct message": messaging
// someone who has never opened the app isn't a real contact yet. Left
// unfiltered by default since adding a not-yet-arrived person to a channel
// ahead of time is a legitimate, separate use of this same list.
app.get('/api/users', auth.requireAuth, async (req, res) => {
    try {
        // Students are blocked from signing in (STUDENTS_BLOCKED) and aren't
        // part of the application anymore — never surface one in a people
        // picker (add to channel, new DM, etc.), signed-in filter or not.
        const where = { role: { [Op.ne]: 'student' } };
        if (req.query.signed_in === 'true') where.last_seen_at = { [Op.ne]: null };
        res.json(await User.findAll({ where }));
    } catch (e) { res.json([]); }
});

// --- SUPERADMIN: user management ---
// "View all members list" / "View who joined when" — the plain member
// roster, workspace-wide, not scoped to any one channel. Excludes
// never-signed-in placeholder rows (see /api/users above) — a name someone
// bulk-added or promoted-by-email but who never actually opened the app
// isn't a "member" to manage yet, just noise in this list.
app.get('/api/admin/users', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        // Students aren't part of the application anymore (STUDENTS_BLOCKED)
        // — excluded here too, not just from sign-in, so the admin roster
        // reflects who can actually use Orbit going forward.
        const users = await User.findAll({
            where: { last_seen_at: { [Op.ne]: null }, role: { [Op.ne]: 'student' } },
            order: [['createdAt', 'ASC']],
        });
        res.json(users);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** "Change member role (Member → Admin → Owner)" — our role enum's version
 *  of that ladder. Promoting to admin, or demoting someone who currently
 *  is one, is superadmin-only — every other transition (student ↔
 *  faculty ↔ examcell ↔ coordinator) stays available to any app admin,
 *  same as before. */
app.put('/api/admin/users/:id/role', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const { role } = req.body;
        if (!ROLES.includes(role)) return res.status(400).json({ error: 'bad_request', message: `role must be one of: ${ROLES.join(', ')}` });
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        const previous = target.role;
        const touchesAdmin = role === 'admin' || previous === 'admin';
        if (touchesAdmin && !isSuperAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only a superadmin can promote or demote an admin.' });
        }
        target.role = role;
        // Demoting an admin away also clears their superadmin flag — it's
        // meaningless (and a dangling privilege) without the admin role
        // it's layered on top of.
        if (previous === 'admin' && role !== 'admin') target.is_superadmin = false;
        await target.save();
        await logAudit(req.user, 'user.role_changed', 'user', target.id, `${previous} → ${role}`);
        res.json({ success: true, user: target });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Grants or revokes superadmin — superadmin-only, and only on someone who
 *  is already (or is becoming) an app admin; the flag is meaningless on
 *  its own. The very first superadmin comes from migration 041's
 *  bootstrap (every admin at the time it ran), not from this route. */
app.put('/api/admin/users/:id/superadmin', auth.requireAuth, async (req, res) => {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only a superadmin can grant or revoke superadmin.' });
    try {
        const { is_superadmin } = req.body;
        if (typeof is_superadmin !== 'boolean') return res.status(400).json({ error: 'bad_request', message: 'is_superadmin must be true or false' });
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        if (is_superadmin && target.role !== 'admin') {
            return res.status(400).json({ error: 'bad_request', message: 'Make them an admin first — superadmin only applies on top of the admin role.' });
        }
        target.is_superadmin = is_superadmin;
        await target.save();
        await logAudit(req.user, is_superadmin ? 'user.superadmin_granted' : 'user.superadmin_revoked', 'user', target.id, target.name);
        res.json({ success: true, user: target });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** "Deactivate/reactivate members" */
app.put('/api/admin/users/:id/active', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const { active } = req.body;
        if (typeof active !== 'boolean') return res.status(400).json({ error: 'bad_request', message: 'active must be boolean' });
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        if (target.id === req.user.id && !active) {
            return res.status(400).json({ error: 'bad_request', message: "You can't deactivate your own account" });
        }
        target.is_active = active;
        await target.save();
        await logAudit(req.user, active ? 'user.reactivated' : 'user.deactivated', 'user', target.id, null);
        res.json({ success: true, user: target });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * One-time bulk action to go with STUDENTS_BLOCKED: deactivates every
 * currently-active student account in one call, so existing students lose
 * access the same way a newly-blocked sign-in would, instead of staying
 * active just because they signed in before the policy changed.
 * Reversible one at a time via PUT /api/admin/users/:id/active, same as
 * any other deactivation — this isn't a delete.
 */
app.post('/api/admin/users/deactivate-students', auth.requireAuth, async (req, res) => {
    if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only a superadmin can do this.' });
    try {
        const students = await User.findAll({ where: { role: 'student', is_active: { [Op.ne]: false } } });
        for (const u of students) {
            u.is_active = false;
            await u.save();
        }
        await logAudit(req.user, 'user.bulk_deactivated_students', 'user', null, `${students.length} student account(s) deactivated`);
        res.json({ success: true, deactivated: students.length });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Remove members from workspace" — unlike deactivation, this actually
 * evicts them: every channel membership is dropped and the account is
 * deactivated (not deleted — their past messages stay attributed and
 * readable, exactly like Slack's own "deactivated user" behaviour once
 * removed; a hard delete would either orphan every message they ever sent
 * or force cascading deletes through the whole conversation history).
 */
app.delete('/api/admin/users/:id', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        if (target.id === req.user.id) return res.status(400).json({ error: 'bad_request', message: "You can't remove your own account" });
        await ChannelMember.destroy({ where: { userId: target.id } });
        target.is_active = false;
        await target.save();
        await logAudit(req.user, 'user.removed', 'user', target.id, target.campus_email || target.email);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Bulk add members (upload CSV)" — adapted for an SSO-less, no-manual-
 * accounts app: there's no password to set on someone else's behalf, so
 * this takes a list of campus emails instead of a CSV of credentials.
 * Each becomes a real account the moment they first sign in with Google or
 * an email code; here they're just provisioned and dropped into #general.
 */
app.post('/api/admin/users/bulk-add', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const emails = Array.isArray(req.body.emails) ? req.body.emails : [];
        const results = { added: [], skipped: [] };
        for (const raw of emails) {
            const email = String(raw || '').toLowerCase().trim();
            if (!email || !isCampusEmail(email)) { results.skipped.push({ email: raw, reason: 'not a campus email' }); continue; }
            const user = await findOrCreateOrbitUser(email, null);
            results.added.push({ id: user.id, email: user.campus_email });
        }
        await logAudit(req.user, 'user.bulk_added', 'user', null, `${results.added.length} added, ${results.skipped.length} skipped`);
        res.json({ success: true, ...results });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Superadmin can make other people superadmin by email" — provisions the
 * account if it doesn't exist yet (same as bulk-add), then promotes it
 * straight to the global admin role, so this also works for someone who
 * hasn't signed in for the first time yet.
 */
app.post('/api/admin/users/promote-by-email', auth.requireAuth, async (req, res) => {
    // Promotes straight to admin, so this is one of the admin-roster
    // actions — superadmin-only, same as PUT /api/admin/users/:id/role.
    if (!isSuperAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only a superadmin can promote someone to admin.' });
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        if (!email || !isCampusEmail(email)) {
            return res.status(400).json({ error: 'bad_request', message: 'Enter a valid campus email address' });
        }
        const user = await findOrCreateOrbitUser(email, null);
        user.role = 'admin';
        await user.save();
        await logAudit(req.user, 'user.promoted_admin', 'user', user.id, user.campus_email || user.email);
        res.json({ success: true, user });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/api/users/:identifier', auth.requireAuth, async (req, res) => {
    try {
        const user = await User.findOne({ where: { [Op.or]: [{ phone: req.params.identifier }, { id: req.params.identifier }] } });
        if (!user) return res.status(404).json({ error: 'User not found' });
        const isBlockedByMe = user.id === req.user.id
            ? false
            : !!(await Block.findOne({ where: { blocker_id: req.user.id, blocked_id: user.id } }));
        res.json({ ...user.toJSON(), is_blocked_by_me: isBlockedByMe });
    } catch (e) { res.status(500).json(e); }
});

app.put('/api/users/:phone', auth.requireAuth, async (req, res) => {
    try {
        // The path param is not trusted: you may only edit your own profile.
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'User not found' });
        const { name, bio, avatarUrl, status_emoji, status_text, status_duration_minutes, email_digest_opt_out, has_onboarded, birthday } = req.body;
        if (name) user.name = name;
        if (bio) user.bio = bio;
        // "MM-DD" only, no year — opt-out by sending null. Validated here
        // rather than trusted as-is since it drives a daily DB query match.
        if (birthday !== undefined) {
            if (birthday === null || birthday === '') {
                user.birthday = null;
            } else if (/^\d{2}-\d{2}$/.test(birthday)) {
                user.birthday = birthday;
            } else {
                return res.status(400).json({ error: 'bad_request', message: 'birthday must be MM-DD' });
            }
        }
        if (avatarUrl) user.avatarUrl = avatarUrl;
        // Explicit undefined check (not truthy) — status has to be clearable
        // to "", which `if (status_text)` would silently ignore.
        if (status_emoji !== undefined) user.status_emoji = status_emoji;
        if (status_text !== undefined) user.status_text = status_text;
        if (status_duration_minutes !== undefined) {
            user.status_expires_at = status_duration_minutes ? new Date(Date.now() + Number(status_duration_minutes) * 60000) : null;
        }
        if (email_digest_opt_out !== undefined) user.email_digest_opt_out = !!email_digest_opt_out;
        if (has_onboarded !== undefined) user.has_onboarded = !!has_onboarded;
        await user.save();
        res.json({ success: true, user });
    } catch (e) { res.status(500).json(e); }
});

/** Every user I've blocked, for the Settings → Privacy list. */
app.get('/api/users/me/blocked', auth.requireAuth, async (req, res) => {
    try {
        const rows = await Block.findAll({ where: { blocker_id: req.user.id }, order: [['createdAt', 'DESC']] });
        const ids = rows.map((r) => r.blocked_id);
        const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'name', 'avatarUrl'] }) : [];
        res.json(users);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/users/:id/block', auth.requireAuth, async (req, res) => {
    try {
        if (req.params.id === req.user.id) return res.status(400).json({ error: 'bad_request', message: "You can't block yourself." });
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        await Block.findOrCreate({ where: { blocker_id: req.user.id, blocked_id: req.params.id } });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/users/:id/block', auth.requireAuth, async (req, res) => {
    try {
        await Block.destroy({ where: { blocker_id: req.user.id, blocked_id: req.params.id } });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Reports a user (optionally scoped to one message) — logged to the audit
 *  trail admins already have a tab for, rather than a whole new review UI
 *  this phase. */
app.post('/api/users/:id/report', auth.requireAuth, async (req, res) => {
    try {
        const target = await User.findByPk(req.params.id);
        if (!target) return res.status(404).json({ error: 'not_found' });
        const reason = String(req.body.reason || '').trim().slice(0, 500) || '(no reason given)';
        const messageId = req.body.message_id ? String(req.body.message_id) : null;
        await logAudit(req.user, 'user.reported', 'user', target.id, `${target.name}: ${reason}${messageId ? ` (message ${messageId})` : ''}`);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Registers/updates this device's Expo push token — called on every sign-in
 *  and app launch, so it always reflects the most recently active device. */
app.put('/api/users/me/push-token', auth.requireAuth, async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) return res.status(400).json({ error: 'bad_request', message: 'token required' });
        // The same device token can still be sitting on whichever account was
        // last signed in here (logout never used to clear it) — without this,
        // both accounts keep receiving each other's pushes on a shared device.
        await User.update({ push_token: null }, { where: { push_token: token } });
        await User.update({ push_token: token }, { where: { id: req.user.id } });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Clears this device's push token on sign-out, so a shared/reused device
 *  stops receiving pushes for an account nobody is signed into anymore. */
app.delete('/api/users/me/push-token', auth.requireAuth, async (req, res) => {
    try {
        await User.update({ push_token: null }, { where: { id: req.user.id } });
        res.clearCookie('orbit_session', { path: '/' });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Clears the orbit_session cookie the web app picked up at sign-in (see
 *  sendSession above) — no auth required since signing out has nothing left
 *  to check once the client has dropped its own copy of the token. */
app.post('/api/auth/logout', (req, res) => {
    res.clearCookie('orbit_session', { path: '/' });
    res.json({ success: true });
});

// WORKSPACES
app.get('/api/workspaces', auth.requireAuth, async (req, res) => {
    try { res.json(await Workspace.findAll({ include: [{ model: Channel, as: 'channels' }] })); } catch (e) { res.json([]); }
});

app.post('/api/workspaces/:workspaceId/channels', auth.requireAuth, async (req, res) => {
    try {
        const workspaceId = await resolveWorkspaceId(req.params.workspaceId);
        if (!workspaceId) return res.status(404).json({ error: 'not_found', message: 'No workspace' });

        // Slack-style: off (default) lets any member create a channel; an
        // admin can restrict creation to workspace admins only. Replaces
        // the old hardcoded "faculty and staff only" rule.
        if (!isGroupAdmin(req.user)) {
            const ws = await Workspace.findByPk(workspaceId, { attributes: ['restrict_channel_creation'] });
            if (ws?.restrict_channel_creation) {
                return res.status(403).json({
                    error: 'forbidden',
                    message: 'Only workspace admins can create channels right now.',
                });
            }
        }
        const { name, type, description, members } = req.body;

        // "ADMIN: Create public channels (not private)" / "SUPERADMIN: Create
        // channels (public & private)" — only a global admin may create a
        // private one; everyone else who can create at all gets public only.
        // This is a separate rule from restrict_channel_creation above —
        // it always applies, on or off.
        const wantsPrivate = type === 'private';
        if (wantsPrivate && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only workspace admins can create private channels.' });
        }

        const clean = String(name || '').trim().replace(/^#/, '');
        if (!clean) return res.status(400).json({ error: 'bad_request', message: 'Group name is required' });
        if (clean.length > 80) return res.status(400).json({ error: 'bad_request', message: 'Group name is too long' });

        // Creator comes from the session — a body-supplied userId let anyone
        // create a group owned by someone else.
        const creator = req.user.id;

        const channel = await Channel.create({
            workspace_id: workspaceId, name: clean, type: wantsPrivate ? 'private' : 'public',
            topic: description || '', invite_code: crypto.randomBytes(4).toString('hex'), created_by: creator
        });
        await ChannelMember.create({ channelId: channel.id, userId: creator, role: 'admin' });

        // Optional initial members. Unknown ids are skipped rather than failing
        // the whole creation.
        let added = 0;
        if (Array.isArray(members) && members.length) {
            const valid = await User.findAll({ where: { id: { [Op.in]: members.filter((m) => m !== creator) } }, attributes: ['id'] });
            for (const u of valid) {
                const [, created] = await ChannelMember.findOrCreate({
                    where: { channelId: channel.id, userId: u.id },
                    defaults: { channelId: channel.id, userId: u.id, role: 'member' },
                });
                if (created) added++;
            }
        }
        await channel.update({ member_count: added + 1 });

        for (const m of await ChannelMember.findAll({ where: { channelId: channel.id } })) {
            realtime.toUser(m.userId, 'channel-added', { id: channel.id, name: channel.name, topic: channel.topic });
        }

        res.json(channel);
    } catch (e) {
        // A bare json(e) serialises a Sequelize error to {}, which made this
        // fail silently in testing. Name the cause.
        console.error('[CHANNEL-CREATE-ERROR]', e.message, e.parent?.sqlMessage || '');
        res.status(500).json({ error: 'server_error', message: e.message, detail: e.parent?.sqlMessage });
    }
});

// CHANNELS
app.get('/api/channels/:id', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.id, req.user))) {
            return res.status(403).json({ error: 'forbidden', message: 'Not a member of this channel' });
        }
        const ch = await Channel.findByPk(req.params.id);
        if (!ch) return res.status(404).json({ error: 'not_found' });
        // invite_code lets anyone holding it add outsiders — only channel
        // admins, faculty, and superadmins are allowed to invite (see
        // POST /:id/members and /:id/invite-email), so a plain member's
        // response strips it rather than trusting the client to hide it.
        const payload = ch.toJSON();
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        const canInvite = (me && me.role === 'admin') || isGroupAdmin(req.user) || isFacultyEmail(req.user.email);
        if (!canInvite) delete payload.invite_code;
        res.json(payload);
    } catch (e) { res.status(500).json(e); }
});

app.put('/api/channels/:id', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if ((!me || me.role !== 'admin') && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only channel admins can edit channel info' });
        }
        const { restricted_messaging, info_edit_restricted, approval_required, topic, name, archived, avatar_url } = req.body;
        const channel = await Channel.findByPk(req.params.id);
        if (channel) {
            if (restricted_messaging !== undefined) channel.restricted_messaging = restricted_messaging;
            if (info_edit_restricted !== undefined) channel.info_edit_restricted = info_edit_restricted;
            if (approval_required !== undefined) channel.approval_required = approval_required;
            if (topic !== undefined) channel.topic = topic;
            if (name !== undefined) channel.name = name;
            if (avatar_url !== undefined) channel.avatar_url = avatar_url;
            if (archived !== undefined) {
                channel.archived_at = archived ? new Date() : null;
                await logAudit(req.user, archived ? 'channel.archived' : 'channel.unarchived', 'channel', channel.id, channel.name);
            }
            await channel.save();
        }
        res.json(channel);
    } catch (e) { res.status(500).json(e); }
});

/** "View activity logs (audit trail)" */
app.get('/api/admin/audit-log', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const entries = await AuditLog.findAll({ order: [['createdAt', 'DESC']], limit: 200 });
        res.json(entries);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** "Security monitor" — recent suspicious-activity events, most recent first. */
app.get('/api/admin/security-events', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const entries = await SecurityEvent.findAll({ order: [['createdAt', 'DESC']], limit: 200 });
        res.json(entries);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Workspace-level permission toggles — just channel creation for now,
 *  mirroring Slack's "who can create channels" admin setting. Readable by
 *  anyone signed in (clients use it to decide whether to show a "Create
 *  channel" entry at all), writable by workspace admins only. */
app.get('/api/admin/permissions', auth.requireAuth, async (req, res) => {
    try {
        const workspaceId = await resolveWorkspaceId();
        const ws = await Workspace.findByPk(workspaceId, { attributes: ['restrict_channel_creation', 'birthday_channel_id'] });
        res.json({ restrict_channel_creation: !!ws?.restrict_channel_creation, birthday_channel_id: ws?.birthday_channel_id || null });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.put('/api/admin/permissions', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const workspaceId = await resolveWorkspaceId();
        const ws = await Workspace.findByPk(workspaceId);
        if (!ws) return res.status(404).json({ error: 'not_found' });
        if (typeof req.body.restrict_channel_creation === 'boolean') {
            ws.restrict_channel_creation = req.body.restrict_channel_creation;
            await ws.save();
            await logAudit(req.user, 'workspace.channel_creation_restriction_changed', 'workspace', ws.id, `restricted: ${ws.restrict_channel_creation}`);
        }
        // Birthday Bot's one celebrations channel — null clears it (bot
        // goes quiet, same as never having set one).
        if ('birthday_channel_id' in req.body) {
            const channelId = req.body.birthday_channel_id;
            if (channelId) {
                const channel = await Channel.findByPk(channelId, { attributes: ['id'] });
                if (!channel) return res.status(400).json({ error: 'bad_request', message: 'Unknown channel' });
            }
            ws.birthday_channel_id = channelId || null;
            await ws.save();
            await logAudit(req.user, 'workspace.birthday_channel_changed', 'workspace', ws.id, `channel: ${ws.birthday_channel_id}`);
        }
        res.json({ restrict_channel_creation: ws.restrict_channel_creation, birthday_channel_id: ws.birthday_channel_id });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Server health" — CPU/memory/disk/uptime, read live from the OS each
 * call rather than cached, since a superadmin opening this tab wants the
 * current picture, not a stale one from the last poll.
 */
app.get('/api/admin/system-health', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const cores = os.cpus().length || 1;
        const [load1, load5, load15] = os.loadavg();
        const totalMem = os.totalmem();
        const freeMem = os.freemem();

        let disk = null;
        try {
            // fs.statfsSync needs Node 18.15+ — the production box already
            // requires Node 18 for global fetch elsewhere, but guard anyway
            // so an older Node just hides the disk card instead of 500ing.
            const stat = fs.statfsSync('/');
            const totalBytes = stat.blocks * stat.bsize;
            const freeBytes = stat.bfree * stat.bsize;
            const usedBytes = totalBytes - freeBytes;
            disk = { totalBytes, usedBytes, freeBytes, usagePercent: totalBytes ? Math.round((usedBytes / totalBytes) * 100) : 0 };
        } catch (e) { /* statfs unsupported on this platform/Node version — omit the card */ }

        res.json({
            cpu: { load1, load5, load15, cores, usagePercent: Math.min(100, Math.round((load1 / cores) * 100)) },
            memory: { totalBytes: totalMem, usedBytes: totalMem - freeMem, freeBytes: freeMem, usagePercent: Math.round(((totalMem - freeMem) / totalMem) * 100) },
            disk,
            processUptimeSeconds: Math.round(process.uptime()),
            systemUptimeSeconds: Math.round(os.uptime()),
            timestamp: Date.now(),
        });
    } catch (e) {
        console.error('[system-health]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** "Activity monitor" — a live snapshot, not a log: who's online right now and today's volume. */
app.get('/api/admin/activity-summary', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
        const [onlineUsers, totalUsers, messagesToday, activeChannels, totalChannels] = await Promise.all([
            User.count({ where: { presence: 'online' } }),
            User.count(),
            Message.count({ where: { timestamp: { [Op.gte]: since24h.getTime() } } }),
            Channel.count({ where: { is_active: true } }),
            Channel.count(),
        ]);
        res.json({ onlineUsers, totalUsers, messagesToday, activeChannels, totalChannels });
    } catch (e) {
        console.error('[activity-summary]', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** "View deleted messages" */
app.get('/api/admin/deleted-messages', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const messages = await Message.findAll({
            where: { deleted_at: { [Op.ne]: null } },
            order: [['deleted_at', 'DESC']],
            limit: 200,
        });
        res.json(messages.map((m) => ({
            id: m.id, container_id: m.channelId || m.dm_id, sender_id: m.senderId, sender_name: m.senderName,
            text: m.body, sent_at: m.timestamp, deleted_at: m.deleted_at,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** "View message edit history" */
app.get('/api/admin/messages/:id/history', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const msg = await Message.findByPk(req.params.id);
        if (!msg) return res.status(404).json({ error: 'not_found' });
        res.json({ current: msg.body, history: msg.edit_history || [] });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** "DELETE CHANNEL" — superadmin only, not even the channel's own creator/admin. */
app.delete('/api/channels/:id', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only workspace admins can delete a channel.' });
    try {
        const channel = await Channel.findByPk(req.params.id);
        if (!channel) return res.status(404).json({ error: 'not_found' });
        await ChannelMember.destroy({ where: { channelId: channel.id } });
        await Message.destroy({ where: { channelId: channel.id } });
        await logAudit(req.user, 'channel.deleted', 'channel', channel.id, channel.name);
        await channel.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/**
 * "Deactivate/reactivate a channel" — the superadmin-facing alternative to
 * deleting one outright. History and membership stay intact; while inactive
 * the channel disappears from every non-admin's list (canViewChannel/
 * canAccessContainer) and message sends are rejected for everyone, no admin
 * bypass, until reactivated here.
 */
app.put('/api/channels/:id/active', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only workspace admins can deactivate a channel.' });
    try {
        const { active } = req.body;
        if (typeof active !== 'boolean') return res.status(400).json({ error: 'bad_request', message: 'active must be boolean' });
        const channel = await Channel.findByPk(req.params.id);
        if (!channel) return res.status(404).json({ error: 'not_found' });
        channel.is_active = active;
        await channel.save();
        await logAudit(req.user, active ? 'channel.reactivated' : 'channel.deactivated', 'channel', channel.id, channel.name);
        res.json({ success: true, channel });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

// --- Apps platform: OAuth authorization server (Phase 1) ---
//
// CU Orbit acting as its own OAuth 2.0 provider so a third-party app's
// backend can request installation. No admin UI yet in Phase 1 — Apps and
// SlashCommands are registered directly (a throwaway script inserting rows),
// and consent is a plain admin-gated POST. See the "Apps platform" plan for
// the full design and later phases.

/** Consent-screen data: app name/icon/requested scopes, validated before any
 *  consent UI renders. Not behind requireAuth — the consent page itself calls
 *  this before the user is necessarily known to have a valid CU Orbit session
 *  loaded client-side yet; the actual grant (below) is auth-gated. */
app.get('/api/oauth/authorize-info', async (req, res) => {
    try {
        const { client_id, redirect_uri, scope } = req.query;
        if (!client_id || !redirect_uri) return res.status(400).json({ error: 'bad_request', message: 'client_id and redirect_uri required' });
        const app_ = await App.findOne({ where: { client_id } });
        if (!app_ || app_.status !== 'approved') return res.status(404).json({ error: 'not_found', message: 'Unknown or unapproved app' });
        // Exact match only — no prefix matching, which would be an open-redirect vector.
        if (!(app_.redirect_uris || []).includes(redirect_uri)) {
            return res.status(400).json({ error: 'bad_request', message: 'redirect_uri does not match a registered URI for this app' });
        }
        const requestedScopes = (scope || '').split(' ').filter(Boolean);
        if (!requestedScopes.every((s) => (app_.scopes || []).includes(s))) {
            return res.status(400).json({ error: 'bad_request', message: 'Requested scope exceeds what this app is registered for' });
        }
        res.json({ name: app_.name, description: app_.description, icon_url: app_.icon_url, scopes: requestedScopes.length ? requestedScopes : app_.scopes });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Admin grants consent: creates a short-lived, single-use authorization code. */
app.post('/api/oauth/authorize', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden', message: 'Only workspace admins can install apps.' });
    try {
        const { client_id, redirect_uri, scope, state, code_challenge, code_challenge_method } = req.body;
        if (!client_id || !redirect_uri) return res.status(400).json({ error: 'bad_request', message: 'client_id and redirect_uri required' });
        const app_ = await App.findOne({ where: { client_id } });
        if (!app_ || app_.status !== 'approved') return res.status(404).json({ error: 'not_found', message: 'Unknown or unapproved app' });
        if (!(app_.redirect_uris || []).includes(redirect_uri)) {
            return res.status(400).json({ error: 'bad_request', message: 'redirect_uri does not match a registered URI for this app' });
        }
        const grantedScopes = (scope || '').split(' ').filter(Boolean);
        if (!grantedScopes.every((s) => (app_.scopes || []).includes(s))) {
            return res.status(400).json({ error: 'bad_request', message: 'Requested scope exceeds what this app is registered for' });
        }
        const code = randomToken();
        await AppAuthorizationCode.create({
            code, app_id: app_.id, user_id: req.user.id, redirect_uri,
            scopes: grantedScopes.length ? grantedScopes : app_.scopes,
            code_challenge: code_challenge || null, code_challenge_method: code_challenge_method || null,
            expires_at: new Date(Date.now() + 10 * 60 * 1000),
        });
        // state is generated and validated by the app, not CU Orbit — our only
        // job is to not lose it.
        const url = new URL(redirect_uri);
        url.searchParams.set('code', code);
        if (state) url.searchParams.set('state', state);
        await logAudit(req.user, 'app.authorized', 'app', app_.id, app_.name);
        res.json({ redirect_url: url.toString() });
    } catch (e) { console.error('[oauth-authorize]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/** Token endpoint: authorization_code and refresh_token grants. Not behind
 *  requireAuth — the caller is the app's own backend, authenticated via
 *  client_id/client_secret in the body, not a browser session. */
app.post('/oauth/token', async (req, res) => {
    try {
        const { grant_type, client_id, client_secret } = req.body;
        if (!client_id || !client_secret) return res.status(401).json({ error: 'invalid_client' });
        const app_ = await App.findOne({ where: { client_id } });
        if (!app_ || sha256Hex(client_secret) !== app_.client_secret_hash) {
            return res.status(401).json({ error: 'invalid_client' });
        }

        if (grant_type === 'authorization_code') {
            const { code, redirect_uri, code_verifier } = req.body;
            const row = code && await AppAuthorizationCode.findOne({ where: { code, app_id: app_.id } });
            if (!row || row.used_at || row.expires_at < new Date() || row.redirect_uri !== redirect_uri) {
                return res.status(400).json({ error: 'invalid_grant' });
            }
            if (row.code_challenge) {
                if (!code_verifier) return res.status(400).json({ error: 'invalid_grant', message: 'code_verifier required' });
                const ok = row.code_challenge_method === 'plain'
                    ? code_verifier === row.code_challenge
                    : crypto.createHash('sha256').update(code_verifier).digest('base64url') === row.code_challenge;
                if (!ok) return res.status(400).json({ error: 'invalid_grant', message: 'PKCE verification failed' });
            }
            row.used_at = new Date();
            await row.save();

            // Workspace-wide install: find or create it, and the bot identity
            // that goes with it. A bot only appears/posts in channels an admin
            // separately adds it to — installing here never by itself makes it
            // start posting anywhere.
            let installation = await AppInstallation.findOne({ where: { app_id: app_.id, status: 'active' } });
            if (!installation) {
                const base = String(app_.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
                const bot = await User.create({
                    name: app_.name, handle: `${base}_${crypto.randomBytes(2).toString('hex')}`,
                    avatarUrl: app_.icon_url || '', is_bot: true, app_id: app_.id, role: 'student',
                });
                installation = await AppInstallation.create({
                    app_id: app_.id, installed_by: row.user_id, granted_scopes: row.scopes, bot_user_id: bot.id,
                });
            }

            const access_token = randomToken();
            const refresh_token = randomToken();
            await AppToken.create({
                app_id: app_.id, installation_id: installation.id,
                access_token_hash: sha256Hex(access_token), refresh_token_hash: sha256Hex(refresh_token),
                scopes: row.scopes, expires_at: new Date(Date.now() + 60 * 60 * 1000),
                refresh_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            });
            return res.json({ access_token, refresh_token, token_type: 'Bearer', expires_in: 3600, scope: row.scopes.join(' ') });
        }

        if (grant_type === 'refresh_token') {
            const { refresh_token } = req.body;
            if (!refresh_token) return res.status(400).json({ error: 'invalid_request' });
            const row = await AppToken.findOne({ where: { refresh_token_hash: sha256Hex(refresh_token), app_id: app_.id } });
            if (!row || row.revoked_at || !row.refresh_expires_at || row.refresh_expires_at < new Date()) {
                return res.status(400).json({ error: 'invalid_grant' });
            }
            row.revoked_at = new Date();
            await row.save();
            const access_token = randomToken();
            const next_refresh_token = randomToken();
            await AppToken.create({
                app_id: app_.id, installation_id: row.installation_id,
                access_token_hash: sha256Hex(access_token), refresh_token_hash: sha256Hex(next_refresh_token),
                scopes: row.scopes, expires_at: new Date(Date.now() + 60 * 60 * 1000),
                refresh_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
            });
            return res.json({ access_token, refresh_token: next_refresh_token, token_type: 'Bearer', expires_in: 3600, scope: row.scopes.join(' ') });
        }

        res.status(400).json({ error: 'unsupported_grant_type' });
    } catch (e) { console.error('[oauth-token]', e.message); res.status(500).json({ error: 'server_error' }); }
});

// --- Apps platform: app-facing API (Phase 1) ---
//
// Deliberately a separate, small namespace rather than layering app-token
// support onto the existing /api/* handlers — see requireAppToken's comment.

/** Post as the installed app's bot. Requires the bot to already be a member
 *  of the target channel (an admin's separate, explicit per-channel add) —
 *  OAuth install alone grants API access, not channel presence. */
/** Buttons a bot attaches to a message: up to 5, each a plain {action_id,
 *  text, value?, style?} — same cap and shape whether the app is validating
 *  its own construction or CU Orbit is validating what it sent us. */
function parseActionsBlock(actions) {
    if (!Array.isArray(actions) || !actions.length) return null;
    const buttons = actions.slice(0, 5).map((a) => ({
        action_id: String(a?.action_id || '').slice(0, 100),
        text: String(a?.text || '').slice(0, 40),
        value: a?.value != null ? String(a.value).slice(0, 500) : undefined,
        style: ['primary', 'danger'].includes(a?.style) ? a.style : undefined,
    })).filter((b) => b.action_id && b.text);
    return buttons.length ? { type: 'actions', buttons } : null;
}

app.post('/api/app/messages', requireAppToken, requireScope('chat:write'), async (req, res) => {
    try {
        const { channelId, text, actions } = req.body;
        if (!channelId || channelId.includes('_')) return res.status(400).json({ error: 'bad_request', message: 'channelId (a channel, not a DM) is required' });
        if (!text) return res.status(400).json({ error: 'bad_request', message: 'text required' });
        const bot = await User.findByPk(req.app_.botUserId);
        if (!bot) return res.status(500).json({ error: 'server_error', message: 'Installation has no bot identity' });
        const member = await ChannelMember.findOne({ where: { channelId, userId: bot.id } });
        if (!member) return res.status(403).json({ error: 'forbidden', message: 'This app has not been added to that channel' });
        const ch = await Channel.findByPk(channelId, { attributes: ['is_active'] });
        if (ch && ch.is_active === false) return res.status(403).json({ error: 'channel_deactivated' });
        const msg = await createMessage({
            senderId: bot.id, senderName: bot.name, senderAvatarUrl: bot.avatarUrl, body: text, channelId, type: 'text',
            actionsBlock: parseActionsBlock(actions),
        });
        res.json(msg);
    } catch (e) { console.error('[api-app-messages]', e.message); res.status(500).json({ error: 'server_error' }); }
});

/**
 * A human clicked a button in a bot-posted message. Looks up which app owns
 * that bot, forwards the click as an "interaction" event, and — if the app's
 * response includes new text/buttons — updates the message in place (the
 * same "disable the button after it's clicked" pattern Slack's block-kit
 * apps use), broadcasting the update the same way a reaction toggle does.
 */
app.post('/api/messages/:id/actions', auth.requireAuth, async (req, res) => {
    try {
        const { action_id, value } = req.body;
        if (!action_id) return res.status(400).json({ error: 'bad_request', message: 'action_id required' });
        const msg = await Message.findByPk(req.params.id);
        if (!msg) return res.status(404).json({ error: 'not_found' });
        const containerId = msg.channelId || msg.dm_id;
        if (!(await canAccessContainer(req.user.id, containerId, req.user))) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const block = (msg.attachments || []).find((a) => a.type === 'actions');
        if (!block || !block.buttons?.some((b) => b.action_id === action_id)) {
            return res.status(400).json({ error: 'bad_request', message: 'Unknown action_id for this message' });
        }
        const bot = await User.findByPk(msg.senderId);
        if (!bot?.app_id) return res.status(400).json({ error: 'app_unavailable' });
        const app_ = await App.findByPk(bot.app_id);
        if (!app_ || app_.status !== 'approved' || !app_.events_webhook_url) {
            return res.status(400).json({ error: 'app_unavailable', message: 'This app cannot receive button clicks.' });
        }
        const installation = await AppInstallation.findOne({ where: { app_id: app_.id, status: 'active' } });
        if (!installation) return res.status(400).json({ error: 'app_unavailable' });

        let updated = false;
        try {
            const result = await dispatchInteraction(app_, installation, {
                actionId: action_id, value, user: req.user, channelId: containerId, messageId: msg.id,
            });
            if (typeof result.text === 'string') { msg.body = result.text; updated = true; }
            const newActions = parseActionsBlock(result.actions);
            if (newActions) { msg.attachments = [newActions]; updated = true; }
            else if (result.remove_actions) { msg.attachments = []; updated = true; }
            if (updated) {
                await msg.save();
                realtime.toContainer(containerId, 'message', {
                    id: msg.id, container_id: containerId, sender_id: msg.senderId, sender_name: msg.senderName,
                    sender_avatar_url: msg.senderAvatarUrl, text: msg.body, type: msg.type,
                    attachments: msg.attachments, reactions: msg.reactions, sent_at: Number(msg.timestamp), status: msg.status,
                });
            }
        } catch (e) {
            console.error('[interaction]', action_id, 'failed:', e.message);
        }
        res.json({ success: true, updated });
    } catch (e) { console.error('[message-actions]', e.message); res.status(500).json({ error: 'server_error' }); }
});

// --- Apps platform: admin management (Phase 2) ---
//
// CRUD over Apps/SlashCommands/AppInstallations for the Admin panel's Apps
// tab, replacing the throwaway register-test-app.js script as the way to
// actually register something. Every route here is isGroupAdmin-gated,
// same as the rest of /api/admin/*.

const isValidWebhookUrl = (url) => {
    try {
        const u = new URL(url);
        if (u.protocol === 'https:') return true;
        return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
    } catch { return false; }
};

/** List registered apps (never the secret — only its hash exists server-side anyway). */
app.get('/api/admin/apps', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const apps = await App.findAll({ order: [['createdAt', 'DESC']] });
        res.json(apps.map((a) => ({
            id: a.id, name: a.name, description: a.description, icon_url: a.icon_url,
            client_id: a.client_id, redirect_uris: a.redirect_uris, scopes: a.scopes,
            is_first_party: a.is_first_party, status: a.status, createdAt: a.createdAt,
            event_subscriptions: a.event_subscriptions || [], events_webhook_url: a.events_webhook_url,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Shared by both the admin and self-service create routes. Throws
 *  {status, error, message} on validation failure. */
async function createAppRecord(user, body) {
    const { name, description, icon_url, redirect_uris, scopes } = body;
    if (!name || !String(name).trim()) throw { status: 400, error: 'bad_request', message: 'name required' };
    const uris = Array.isArray(redirect_uris) ? redirect_uris.filter(Boolean) : [];
    if (!uris.length) throw { status: 400, error: 'bad_request', message: 'At least one redirect_uri is required' };
    for (const uri of uris) {
        if (!/^https?:\/\//.test(uri)) throw { status: 400, error: 'bad_request', message: `Invalid redirect_uri: ${uri}` };
    }
    const scopeList = Array.isArray(scopes) && scopes.length ? scopes : ['commands', 'chat:write', 'channels:read'];

    const client_id = `app_${crypto.randomBytes(8).toString('hex')}`;
    const client_secret = randomToken();
    const app_ = await App.create({
        name: String(name).trim(), description: description || '', icon_url: icon_url || '',
        owner_user_id: user.id, client_id, client_secret_hash: sha256Hex(client_secret),
        redirect_uris: uris, scopes: scopeList, is_first_party: false, status: 'approved',
    });
    await logAudit(user, 'app.registered', 'app', app_.id, app_.name);
    return {
        app: { id: app_.id, name: app_.name, client_id: app_.client_id, redirect_uris: uris, scopes: scopeList, status: app_.status },
        client_secret,
    };
}

/** Register a new app. The client_secret is returned exactly once, here — it
 *  is never stored in recoverable form and is never sent back by any other
 *  route, same handling as a GitHub PAT. */
app.post('/api/admin/apps', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        res.json(await createAppRecord(req.user, req.body));
    } catch (e) {
        if (e?.status) return res.status(e.status).json({ error: e.error, message: e.message });
        console.error('[admin-apps-create]', e.message); res.status(500).json({ error: 'server_error' });
    }
});

// Self-service developer routes: matches real Slack — anyone can build an
// app (this section); only installing it into the actual workspace
// (POST /api/oauth/authorize) needs a workspace admin.
app.post('/api/apps', auth.requireAuth, async (req, res) => {
    try {
        res.json(await createAppRecord(req.user, req.body));
    } catch (e) {
        if (e?.status) return res.status(e.status).json({ error: e.error, message: e.message });
        console.error('[apps-create]', e.message); res.status(500).json({ error: 'server_error' });
    }
});

app.get('/api/apps/mine', auth.requireAuth, async (req, res) => {
    try {
        const apps = await App.findAll({ where: { owner_user_id: req.user.id }, order: [['createdAt', 'DESC']] });
        res.json(apps.map((a) => ({
            id: a.id, name: a.name, description: a.description, icon_url: a.icon_url,
            client_id: a.client_id, redirect_uris: a.redirect_uris, scopes: a.scopes,
            status: a.status, createdAt: a.createdAt,
            event_subscriptions: a.event_subscriptions || [], events_webhook_url: a.events_webhook_url,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Suspend/reactivate an app — a suspended app can no longer complete the OAuth
 *  handshake (authorize-info / authorize both check status), but existing
 *  installations and issued tokens are untouched (revoke those separately). */
app.put('/api/admin/apps/:id/status', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const { status } = req.body;
        if (!['approved', 'suspended'].includes(status)) return res.status(400).json({ error: 'bad_request' });
        const app_ = await App.findByPk(req.params.id);
        if (!app_) return res.status(404).json({ error: 'not_found' });
        app_.status = status;
        await app_.save();
        await logAudit(req.user, status === 'suspended' ? 'app.suspended' : 'app.reactivated', 'app', app_.id, app_.name);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

const KNOWN_APP_EVENTS = ['app_mention'];

/** Configure the Events-API-style webhook: which events this app wants
 *  pushed to it (currently just @mention), and where. Leaving the webhook
 *  url blank disables events without affecting slash commands/chat:write —
 *  they're independent capabilities. */
app.put('/api/admin/apps/:id/events', auth.requireAuth, async (req, res) => {
    try {
        const app_ = await App.findByPk(req.params.id);
        if (!app_) return res.status(404).json({ error: 'not_found' });
        if (!canManageApp(req.user, app_)) return res.status(403).json({ error: 'forbidden' });
        const { events_webhook_url, event_subscriptions } = req.body;
        if (events_webhook_url && !isValidWebhookUrl(events_webhook_url)) {
            return res.status(400).json({ error: 'bad_request', message: 'events_webhook_url must be https:// (or http://localhost for local testing)' });
        }
        const subs = Array.isArray(event_subscriptions) ? event_subscriptions.filter((e) => KNOWN_APP_EVENTS.includes(e)) : [];
        app_.events_webhook_url = events_webhook_url || null;
        app_.event_subscriptions = subs;
        await app_.save();
        await logAudit(req.user, 'app.events_updated', 'app', app_.id, app_.name);
        res.json({ success: true, events_webhook_url: app_.events_webhook_url, event_subscriptions: app_.event_subscriptions });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Installations for one app, with their bot identity, for the revoke list. */
app.get('/api/admin/apps/:id/installations', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const installations = await AppInstallation.findAll({ where: { app_id: req.params.id }, order: [['createdAt', 'DESC']] });
        const botIds = installations.map((i) => i.bot_user_id).filter(Boolean);
        const bots = botIds.length ? await User.findAll({ where: { id: { [Op.in]: botIds } } }) : [];
        res.json(installations.map((i) => ({
            id: i.id, installed_by: i.installed_by, granted_scopes: i.granted_scopes,
            status: i.status, revoked_at: i.revoked_at, createdAt: i.createdAt,
            bot_user: bots.find((b) => b.id === i.bot_user_id) ? { id: i.bot_user_id, name: bots.find((b) => b.id === i.bot_user_id).name, handle: bots.find((b) => b.id === i.bot_user_id).handle } : null,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Revoke an installation: flips it to revoked and kills every token issued
 *  under it, so a stolen/leaked access token stops working immediately
 *  rather than lingering until its 1h expiry. */
app.post('/api/admin/apps/:id/installations/:instId/revoke', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const installation = await AppInstallation.findOne({ where: { id: req.params.instId, app_id: req.params.id } });
        if (!installation) return res.status(404).json({ error: 'not_found' });
        installation.status = 'revoked';
        installation.revoked_at = new Date();
        await installation.save();
        await AppToken.update({ revoked_at: new Date() }, { where: { installation_id: installation.id, revoked_at: null } });
        const app_ = await App.findByPk(req.params.id);
        await logAudit(req.user, 'app.installation_revoked', 'app', req.params.id, app_?.name || req.params.id);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Slash commands registered by one app. */
app.get('/api/admin/apps/:id/slash-commands', auth.requireAuth, async (req, res) => {
    try {
        const app_ = await App.findByPk(req.params.id);
        if (!app_) return res.status(404).json({ error: 'not_found' });
        if (!canManageApp(req.user, app_)) return res.status(403).json({ error: 'forbidden' });
        const rows = await SlashCommand.findAll({ where: { app_id: req.params.id }, order: [['command', 'ASC']] });
        res.json(rows);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

/** Register a slash command for an app. Command names are global — first to
 *  register "/foo" owns it — so a duplicate is a 409, not a silent overwrite. */
app.post('/api/admin/apps/:id/slash-commands', auth.requireAuth, async (req, res) => {
    try {
        const app_ = await App.findByPk(req.params.id);
        if (!app_) return res.status(404).json({ error: 'not_found' });
        if (!canManageApp(req.user, app_)) return res.status(403).json({ error: 'forbidden' });
        let { command, description, usage_hint, webhook_url } = req.body;
        command = String(command || '').trim().replace(/^\//, '').toLowerCase();
        if (!command || !/^[a-z0-9_-]+$/.test(command)) {
            return res.status(400).json({ error: 'bad_request', message: 'command must be letters/numbers/-/_ only' });
        }
        if (!webhook_url || !isValidWebhookUrl(webhook_url)) {
            return res.status(400).json({ error: 'bad_request', message: 'webhook_url must be https:// (or http://localhost for local testing)' });
        }
        const existing = await SlashCommand.findOne({ where: { command } });
        if (existing) return res.status(409).json({ error: 'conflict', message: `/${command} is already registered` });
        const row = await SlashCommand.create({ app_id: app_.id, command, description: description || '', usage_hint: usage_hint || '', webhook_url });
        await logAudit(req.user, 'app.slash_command_added', 'app', app_.id, `/${command}`);
        res.json(row);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/admin/slash-commands/:id', auth.requireAuth, async (req, res) => {
    if (!isGroupAdmin(req.user)) return res.status(403).json({ error: 'forbidden' });
    try {
        const row = await SlashCommand.findByPk(req.params.id);
        if (!row) return res.status(404).json({ error: 'not_found' });
        await logAudit(req.user, 'app.slash_command_removed', 'app', row.app_id, `/${row.command}`);
        await row.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.get('/api/channels/:id/members', auth.requireAuth, async (req, res) => {
    try {
        if (!(await canViewChannel(req.user.id, req.params.id, req.user))) {
            return res.json([]);
        }
        const members = await ChannelMember.findAll({ where: { channelId: req.params.id } });
        const memberIds = members.map(m => m.userId);
        const users = memberIds.length ? await User.findAll({ where: { id: { [Op.in]: memberIds } } }) : [];
        res.json(users.map(u => {
            const member = members.find(m => m.userId === u.id);
            return { ...u.toJSON(), role: member ? member.role : 'member' };
        }));
    } catch (e) { res.json([]); }
});

/** Installed apps' bots not already in this channel — the picklist behind
 *  "Add app" in Channel Info. Same permission bar as adding a human member:
 *  a bot only ever appears/posts in a channel an admin/faculty explicitly
 *  put it in, and this is that explicit action. Adding the bot itself still
 *  goes through the ordinary POST /members below — a bot is just a User row. */
app.get('/api/channels/:id/available-apps', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if ((!me || me.role !== 'admin') && !isGroupAdmin(req.user) && !isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const installations = await AppInstallation.findAll({ where: { status: 'active' } });
        const existingBotIds = new Set(
            (await ChannelMember.findAll({ where: { channelId: req.params.id } })).map((m) => m.userId)
        );
        const candidates = installations.filter((i) => i.bot_user_id && !existingBotIds.has(i.bot_user_id));
        const botIds = candidates.map((i) => i.bot_user_id);
        const bots = botIds.length ? await User.findAll({ where: { id: { [Op.in]: botIds } }, attributes: ['id', 'name', 'avatarUrl'] }) : [];
        const apps = candidates.length ? await App.findAll({ where: { id: { [Op.in]: candidates.map((i) => i.app_id) } }, attributes: ['id', 'name'] }) : [];
        res.json(candidates.map((i) => ({
            installation_id: i.id,
            bot_user_id: i.bot_user_id,
            bot: bots.find((b) => b.id === i.bot_user_id),
            app_name: apps.find((a) => a.id === i.app_id)?.name,
        })));
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/:id/members', auth.requireAuth, async (req, res) => {
    try {
        // userId is the person being added; the adder is always the session user
        // (addedBy/adderName from the body were spoofable in the audit trail).
        const { userId, role } = req.body;
        if (!userId) return res.status(400).json({ error: 'bad_request', message: 'userId required' });

        const adder = await User.findByPk(req.user.id);
        if (!adder) return res.status(401).json({ error: 'unauthorized' });

        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if (!me) return res.status(403).json({ error: 'forbidden', message: 'Join the channel before adding others' });
        // Adding people is a channel-admin act, or a faculty-email person's
        // act — an ordinary student member cannot add others, mirroring the
        // same rule that gates channel creation.
        if (me.role !== 'admin' && !isGroupAdmin(req.user) && !isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only channel admins or faculty can add members' });
        }
        // Granting admin is a channel-admin-only act; otherwise any member
        // (once past the check above) could escalate whoever they invite.
        if (role === 'admin' && me.role !== 'admin' && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only channel admins can grant admin' });
        }

        const channel = await Channel.findByPk(req.params.id);
        // The person who created the channel is permanent admin — no one,
        // including another admin, can demote or remove them.
        if (channel && channel.created_by === userId && role !== undefined && role !== 'admin') {
            return res.status(403).json({ error: 'forbidden', message: "The channel creator can't be demoted" });
        }

        const [member, created] = await ChannelMember.findOrCreate({ where: { channelId: req.params.id, userId: userId }, defaults: { channelId: req.params.id, userId: userId, role: role || 'member' } });
        if (created) {
            if (channel) await channel.increment('member_count');
            const added = await User.findByPk(userId, { attributes: ['name'] });
            await Message.create({ channelId: req.params.id, senderId: adder.id, senderName: adder.name, body: `${adder.name} added ${added?.name || 'a member'}`, type: 'system', timestamp: Date.now() });
            triggerWorkflows(req.params.id, 'member_joined', { triggerUserName: added?.name || 'a member' });
        } else if (role !== undefined && role !== member.role) {
            // Not a fresh add — this is a promote/demote of someone already
            // in the channel, which findOrCreate's `defaults` silently
            // ignores on an existing row.
            member.role = role;
            await member.save();
            const changed = await User.findByPk(userId, { attributes: ['name'] });
            const verb = role === 'admin' ? 'made' : 'removed';
            const body = role === 'admin'
                ? `${adder.name} made ${changed?.name || 'a member'} an admin`
                : `${adder.name} removed ${changed?.name || 'a member'} as admin`;
            await Message.create({ channelId: req.params.id, senderId: adder.id, senderName: adder.name, body, type: 'system', timestamp: Date.now() });
            await logAudit(req.user, role === 'admin' ? 'channel.member_promoted' : 'channel.member_demoted', 'channel', req.params.id, `${adder.name} ${verb === 'made' ? 'promoted' : 'demoted'} ${changed?.name || userId}`);
        }
        res.json({ success: true });
    } catch (e) { res.status(500).json(e); }
});

/**
 * "Bulk add by CSV" for a single channel — same idea as the workspace-wide
 * admin one, but scoped to one channel and gated by the same rule as the
 * single-add route above (channel admin, app admin, or faculty). Only
 * faculty-convention emails are accepted: students can't sign in at all
 * (STUDENTS_BLOCKED), so provisioning one here would just create an account
 * that can never actually join.
 */
app.post('/api/channels/:id/members/bulk-add', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if (!me) return res.status(403).json({ error: 'forbidden', message: 'Join the channel before adding others' });
        if (me.role !== 'admin' && !isGroupAdmin(req.user) && !isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only channel admins or faculty can add members' });
        }

        const emails = Array.isArray(req.body.emails) ? req.body.emails : [];
        if (emails.length > 500) return res.status(400).json({ error: 'bad_request', message: 'Up to 500 emails at a time' });

        const channel = await Channel.findByPk(req.params.id);
        const adder = await User.findByPk(req.user.id);
        const results = { added: [], skipped: [] };
        for (const raw of emails) {
            const email = String(raw || '').toLowerCase().trim();
            if (!email) continue;
            if (!isFacultyEmail(email)) { results.skipped.push({ email: raw, reason: 'not a faculty/staff campus email' }); continue; }
            const user = await findOrCreateOrbitUser(email, null);
            const [, created] = await ChannelMember.findOrCreate({
                where: { channelId: req.params.id, userId: user.id },
                defaults: { channelId: req.params.id, userId: user.id, role: 'member' },
            });
            if (created) {
                if (channel) await channel.increment('member_count');
                results.added.push({ id: user.id, email: user.campus_email });
            } else {
                results.skipped.push({ email, reason: 'already a member' });
            }
        }

        if (results.added.length) {
            await Message.create({
                channelId: req.params.id, senderId: adder.id, senderName: adder.name,
                body: `${adder.name} added ${results.added.length} member${results.added.length === 1 ? '' : 's'} via CSV`,
                type: 'system', timestamp: Date.now(),
            });
            await logAudit(req.user, 'channel.bulk_added', 'channel', req.params.id, `${results.added.length} added, ${results.skipped.length} skipped`);
        }
        res.json({ success: true, ...results });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/channels/:id/members/:userId', auth.requireAuth, async (req, res) => {
    try {
        // Removing someone else requires channel-admin rights; anyone may remove
        // themselves (leaving). Previously any caller could evict any member.
        const target = req.params.userId;
        if (target !== req.user.id) {
            const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
            if (!me || me.role !== 'admin') {
                return res.status(403).json({ error: 'forbidden', message: 'Only channel admins can remove members' });
            }
        }
        // The channel creator can never be removed — not by another admin,
        // and not even by leaving themselves, so a channel is never left
        // with no one permanently responsible for it.
        const channel = await Channel.findByPk(req.params.id);
        if (channel && channel.created_by === target) {
            return res.status(403).json({ error: 'forbidden', message: "The channel creator can't be removed" });
        }
        const deleted = await ChannelMember.destroy({ where: { channelId: req.params.id, userId: target } });
        if (deleted) {
            if (channel) await channel.decrement('member_count');
            res.json({ success: true });
        } else { res.status(404).json({ error: 'Member not found' }); }
    } catch (e) { res.status(500).json(e); }
});

/**
 * "Add members through email, not just invite link" — sends the same
 * /join/:code link the share button produces, just via email instead of a
 * copy-paste. Clicking it lands on the join screen; if they aren't signed
 * in yet, both clients hold onto the code through sign-in and complete the
 * join right after (see App.jsx's ?join= effect / mobile's pendingJoinCode).
 */
app.post('/api/channels/:id/invite-email', auth.requireAuth, async (req, res) => {
    try {
        const email = String(req.body.email || '').toLowerCase().trim();
        if (!email) return res.status(400).json({ error: 'bad_request', message: 'email required' });
        if (!isCampusEmail(email)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only campus email addresses can be invited' });
        }
        if (!mailer) {
            console.error('[invite-email] SMTP is not configured — cannot send invites');
            return res.status(503).json({ error: 'not_configured' });
        }

        const channel = await Channel.findByPk(req.params.id);
        if (!channel) return res.status(404).json({ error: 'not_found' });

        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if ((!me || me.role !== 'admin') && !isGroupAdmin(req.user) && !isFacultyEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only channel admins or faculty can invite people' });
        }

        const joinUrl = `${process.env.APP_URL || 'https://letsconnect.cutm.ac.in'}/join/${channel.invite_code}`;
        const inviter = await User.findByPk(req.user.id);
        await logAudit(req.user, 'channel.invited_by_email', 'channel', channel.id, email);
        res.json({ success: true });

        mailer.sendMail({
            from: process.env.SMTP_FROM || process.env.SMTP_USER,
            to: email,
            subject: `${inviter?.name || 'Someone'} invited you to #${channel.name} on Let's Connect`,
            text: `${inviter?.name || 'Someone'} invited you to join #${channel.name} on Let's Connect.\n\nJoin here: ${joinUrl}\n\nIf you don't have a Let's Connect account yet, signing in with your campus Google account or email creates one automatically.`,
        }).catch((e) => console.error('[invite-email] send failed:', e.message));
    } catch (e) {
        console.error('[invite-email] failed:', e.message);
        res.status(500).json({ error: 'server_error' });
    }
});

/** Pending invite-link joins a channel admin (or superadmin) needs to act on. */
app.get('/api/channels/:id/join-requests', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if (me?.role !== 'admin' && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const requests = await ChannelJoinRequest.findAll({ where: { channelId: req.params.id, status: 'pending' }, order: [['createdAt', 'ASC']] });
        res.json(requests);
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/:id/join-requests/:reqId/approve', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if (me?.role !== 'admin' && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const request = await ChannelJoinRequest.findOne({ where: { id: req.params.reqId, channelId: req.params.id, status: 'pending' } });
        if (!request) return res.status(404).json({ error: 'not_found' });

        const channel = await Channel.findByPk(req.params.id);
        const [member, created] = await ChannelMember.findOrCreate({ where: { channelId: req.params.id, userId: request.userId }, defaults: { channelId: req.params.id, userId: request.userId, role: 'member' } });
        if (created) {
            if (channel) await channel.increment('member_count');
            await Message.create({ channelId: req.params.id, senderId: request.userId, senderName: request.userName || 'Someone', body: `${request.userName || 'Someone'} joined via invite link`, type: 'system', timestamp: Date.now() });
        }
        request.status = 'approved';
        await request.save();
        await logAudit(req.user, 'channel.join_approved', 'channel', req.params.id, request.userName);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/:id/join-requests/:reqId/reject', auth.requireAuth, async (req, res) => {
    try {
        const me = await ChannelMember.findOne({ where: { channelId: req.params.id, userId: req.user.id } });
        if (me?.role !== 'admin' && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        const request = await ChannelJoinRequest.findOne({ where: { id: req.params.reqId, channelId: req.params.id, status: 'pending' } });
        if (!request) return res.status(404).json({ error: 'not_found' });
        request.status = 'rejected';
        await request.save();
        await logAudit(req.user, 'channel.join_rejected', 'channel', req.params.id, request.userName);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/channels/join-by-link', auth.requireAuth, async (req, res) => {
    try {
        // Who's joining comes from the session, not the body — the previous
        // body-supplied userId meant anyone could add anyone to any channel
        // just by knowing their id.
        const userId = req.user.id;
        if (!isCampusEmail(req.user.email)) {
            return res.status(403).json({ error: 'forbidden', message: 'Only campus accounts can join channels' });
        }
        const { inviteCode } = req.body;
        const channel = await Channel.findOne({ where: { invite_code: inviteCode } });
        if (!channel) return res.status(404).json({ error: 'not_found', message: 'Invalid or expired invite link' });
        // Students always need an admin to let them in via invite link, even
        // when the channel itself hasn't turned approval_required on — that
        // toggle is for faculty-vs-faculty channels, not a way to accidentally
        // let a link admit students unchecked.
        const requiresApproval = channel.approval_required || req.user.role === 'student';
        if (requiresApproval) {
            const already = await ChannelMember.findOne({ where: { channelId: channel.id, userId } });
            if (already) return res.json({ success: true, channel });
            const user = await User.findByPk(userId);
            await ChannelJoinRequest.findOrCreate({
                where: { channelId: channel.id, userId, status: 'pending' },
                defaults: { channelId: channel.id, userId, userName: user?.name || 'Someone' },
            });
            return res.json({ success: true, pendingApproval: true, channel });
        }
        const [member, created] = await ChannelMember.findOrCreate({ where: { channelId: channel.id, userId: userId }, defaults: { channelId: channel.id, userId: userId, role: 'member' } });
        if (created) {
            await channel.increment('member_count');
            const user = await User.findByPk(userId);
            await Message.create({ channelId: channel.id, senderId: userId, senderName: user?.name || 'Someone', body: `${user?.name || 'Someone'} joined via invite link`, type: 'system', timestamp: Date.now() });
            triggerWorkflows(channel.id, 'member_joined', { triggerUserName: user?.name || 'Someone' });
        }
        res.json({ success: true, channel });
    } catch (e) { res.status(500).json(e); }
});

app.post('/api/channels/:id/typing', auth.requireAuth, async (req, res) => {
    try {
        const typist = await User.findByPk(req.user.id);
        if (!typist) return res.status(401).json({ error: 'unauthorized' });
        await TypingStatus.upsert({ channelId: req.params.id, userId: typist.id, userName: typist.name, lastTypedAt: Date.now() });
        res.json({ success: true });
    } catch (e) { res.status(500).json(e); }
});

app.get('/api/channels/:id/typing', auth.requireAuth, async (req, res) => {
    try {
        const fiveSecondsAgo = Date.now() - 5000;
        const typing = await TypingStatus.findAll({ where: { channelId: req.params.id, lastTypedAt: { [Op.gt]: fiveSecondsAgo } } });
        res.json(typing);
    } catch (e) { res.json([]); }
});

// "Upload files (unlimited / 50MB / 10MB)" — tiered by role.
const FILE_SIZE_LIMIT_MEMBER = 10 * 1024 * 1024;
const FILE_SIZE_LIMIT_CHANNEL_ADMIN = 50 * 1024 * 1024;

// --- Custom emoji ---

const EMOJI_NAME_RE = /^[a-z0-9_]{2,32}$/;
const EMOJI_MAX_BYTES = 256 * 1024;
const EMOJI_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

app.get('/api/custom-emojis', auth.requireAuth, async (req, res) => {
    try {
        const rows = await CustomEmoji.findAll({ order: [['name', 'ASC']] });
        res.json(rows);
    } catch (e) { res.json([]); }
});

app.post('/api/custom-emojis', auth.requireAuth, upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'bad_request', message: 'file required' });
        const name = String(req.body.name || '').trim().toLowerCase();
        if (!EMOJI_NAME_RE.test(name)) {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ error: 'bad_request', message: 'Name must be 2-32 lowercase letters, numbers, or underscores.' });
        }
        if (!EMOJI_MIME_TYPES.includes(req.file.mimetype)) {
            fs.unlink(req.file.path, () => {});
            return res.status(400).json({ error: 'bad_request', message: 'Only PNG, JPEG, GIF, or WebP images are allowed.' });
        }
        if (req.file.size > EMOJI_MAX_BYTES) {
            fs.unlink(req.file.path, () => {});
            return res.status(413).json({ error: 'file_too_large', message: 'Custom emoji images are limited to 256KB.' });
        }
        if (await CustomEmoji.findOne({ where: { name } })) {
            fs.unlink(req.file.path, () => {});
            return res.status(409).json({ error: 'conflict', message: `:${name}: already exists` });
        }
        const emoji = await CustomEmoji.create({
            name, image_url: `/uploads/${req.file.filename}`, created_by: req.user.id,
        });
        await logAudit(req.user, 'emoji.uploaded', 'emoji', emoji.id, `:${name}:`);
        res.json(emoji);
    } catch (e) { console.error('[custom-emoji-upload]', e.message); res.status(500).json({ error: 'server_error' }); }
});

app.delete('/api/custom-emojis/:id', auth.requireAuth, async (req, res) => {
    try {
        const emoji = await CustomEmoji.findByPk(req.params.id);
        if (!emoji) return res.status(404).json({ error: 'not_found' });
        if (emoji.created_by !== req.user.id && !isGroupAdmin(req.user)) {
            return res.status(403).json({ error: 'forbidden' });
        }
        await logAudit(req.user, 'emoji.removed', 'emoji', emoji.id, `:${emoji.name}:`);
        await emoji.destroy();
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: 'server_error' }); }
});

app.post('/api/upload', auth.requireAuth, upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).send('No file uploaded.');

    if (!isGroupAdmin(req.user)) {
        const isChannelAdminAnywhere = !!(await ChannelMember.findOne({ where: { userId: req.user.id, role: 'admin' } }));
        const limit = isChannelAdminAnywhere ? FILE_SIZE_LIMIT_CHANNEL_ADMIN : FILE_SIZE_LIMIT_MEMBER;
        if (req.file.size > limit) {
            fs.unlink(req.file.path, () => {});
            return res.status(413).json({ error: 'file_too_large', message: `Files are limited to ${Math.round(limit / (1024 * 1024))}MB for your account.` });
        }
    }

    // req.file.filename is the on-disk name (timestamp-prefixed to avoid
    // collisions) — originalname is what the sender actually called it, and
    // is what should be shown to and saved by the recipient. See
    // desiredUploadName() above for why the query param can override it.
    res.json({ url: `/uploads/${req.file.filename}`, name: desiredUploadName(req) || req.file.originalname });
});

// SPA FALLBACK — must stay last, after every route above, so it only catches
// paths no real route claimed. API 404s are left to Express.
//
// A direct hit or hard-refresh on a client-side route (e.g. /app/settings)
// isn't a real file, and express.static's index:false means it never
// auto-resolves to public/app/index.html on its own — without the /app
// check below this fell through to the LEGACY_INDEX branch instead, silently
// serving the old pre-React portal in place of the real app.
app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    if (req.path.startsWith('/app')) {
        return res.sendFile(fs.existsSync(APP_INDEX) ? APP_INDEX : LEGACY_INDEX);
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = 3000;
const httpServer = require('http').createServer(app);

// Sockets share the HTTP server, so there is one port, one TLS termination and
// one set of CORS rules.
realtime.init(httpServer, {
    canAccess: canAccessContainer,
    onPresence: (userId, online) => {
        User.update(
            { presence: online ? 'online' : 'offline', last_seen_at: new Date() },
            { where: { id: userId } }
        ).catch(() => { /* presence is best-effort */ });
    },
});

httpServer.listen(PORT, '0.0.0.0', () => console.log(`🚀 CU Orbit Server ready on port ${PORT} (realtime enabled)`));
