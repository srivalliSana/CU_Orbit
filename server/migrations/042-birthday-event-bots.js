/**
 * Migration 042 — Birthday bot + Event bot (Slack BirthdayBot / Events app
 * equivalents).
 *
 * - Users.birthday: opt-in "MM-DD" string (no year — this is an
 *   announcement feature, not an age record).
 * - Workspaces.birthday_channel_id / last_birthday_run_date: the one
 *   admin-designated channel birthdays post into, and a once-a-day guard so
 *   a restart can't double-post the same morning.
 * - Messages.type gains 'event'; Messages.event_id mirrors poll_id's
 *   pattern (type === 'event' implies an Events row holds the details).
 * - Events / EventRsvps: one row per created event, one RSVP per member.
 * - Seeds two built-in bot Users (fixed ids, is_bot = 1, no app_id — unlike
 *   the Apps platform's per-installation bots, these are singletons the
 *   server itself posts through, same as the ⚡-prefixed Workflow sender).
 *
 * Idempotent; safe to re-run.
 *
 * Usage:
 *   node migrations/042-birthday-event-bots.js --dry-run
 *   node migrations/042-birthday-event-bots.js
 */

const { Sequelize, QueryTypes } = require('sequelize');
require('dotenv').config();

const DRY_RUN = process.argv.includes('--dry-run');
const DB = process.env.DB_NAME || 'cu_orbit';

const sequelize = new Sequelize(DB, process.env.DB_USER || 'root', process.env.DB_PASS || '', {
    host: process.env.DB_HOST || 'localhost',
    dialect: 'mysql',
    logging: false,
});

const BIRTHDAY_BOT_ID = '10000000-0000-4000-8000-000000000001';
const EVENT_BOT_ID = '10000000-0000-4000-8000-000000000002';

const tableExists = async (table) => {
    const rows = await sequelize.query(
        `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = :db AND TABLE_NAME = :table`,
        { replacements: { db: DB, table }, type: QueryTypes.SELECT }
    );
    return rows.length > 0;
};

const columnExists = async (table, column) => {
    const rows = await sequelize.query(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = :db AND TABLE_NAME = :table AND COLUMN_NAME = :column`,
        { replacements: { db: DB, table, column }, type: QueryTypes.SELECT }
    );
    return rows.length > 0;
};

async function main() {
    await sequelize.authenticate();
    console.log(`Connected to ${DB}. Mode: ${DRY_RUN ? 'DRY RUN (no writes)' : 'APPLY'}\n`);

    if (await columnExists('Users', 'birthday')) {
        console.log('  skip  Users.birthday (already present)');
    } else {
        console.log('  add   Users.birthday');
        if (!DRY_RUN) await sequelize.query(`ALTER TABLE Users ADD COLUMN birthday VARCHAR(5) NULL`);
    }

    if (await columnExists('Workspaces', 'birthday_channel_id')) {
        console.log('  skip  Workspaces.birthday_channel_id (already present)');
    } else {
        console.log('  add   Workspaces.birthday_channel_id');
        if (!DRY_RUN) await sequelize.query(`ALTER TABLE Workspaces ADD COLUMN birthday_channel_id CHAR(36) NULL`);
    }

    if (await columnExists('Workspaces', 'last_birthday_run_date')) {
        console.log('  skip  Workspaces.last_birthday_run_date (already present)');
    } else {
        console.log('  add   Workspaces.last_birthday_run_date');
        if (!DRY_RUN) await sequelize.query(`ALTER TABLE Workspaces ADD COLUMN last_birthday_run_date VARCHAR(10) NULL`);
    }

    if (await columnExists('Messages', 'event_id')) {
        console.log('  skip  Messages.event_id (already present)');
    } else {
        console.log('  add   Messages.event_id');
        if (!DRY_RUN) await sequelize.query(`ALTER TABLE Messages ADD COLUMN event_id CHAR(36) NULL`);
    }

    // MySQL has no IF NOT EXISTS for enum values — just re-issue the full
    // MODIFY every run; a no-op when 'event' is already in the set.
    console.log('  sync  Messages.type ENUM (+event)');
    if (!DRY_RUN) {
        await sequelize.query(`ALTER TABLE Messages MODIFY COLUMN type ENUM('text','image','video','voice','file','system','poll','event') DEFAULT 'text'`);
    }

    if (await tableExists('Events')) {
        console.log('  skip  Events (already present)');
    } else {
        console.log('  add   table Events');
        if (!DRY_RUN) {
            await sequelize.query(`
                CREATE TABLE Events (
                    id                 CHAR(36)     NOT NULL PRIMARY KEY,
                    channel_id         VARCHAR(255) NOT NULL,
                    created_by         VARCHAR(255) NOT NULL,
                    created_by_name    VARCHAR(255) NULL,
                    title              VARCHAR(255) NOT NULL,
                    description        TEXT         NULL,
                    event_at           DATETIME     NOT NULL,
                    message_id         CHAR(36)     NULL,
                    reminder_24h_sent  TINYINT(1)   NOT NULL DEFAULT 0,
                    reminder_1h_sent   TINYINT(1)   NOT NULL DEFAULT 0,
                    createdAt          DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updatedAt          DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    KEY idx_events_channel (channel_id),
                    KEY idx_events_reminder_sweep (event_at, reminder_24h_sent, reminder_1h_sent)
                )
            `);
        }
    }

    if (await tableExists('EventRsvps')) {
        console.log('  skip  EventRsvps (already present)');
    } else {
        console.log('  add   table EventRsvps');
        if (!DRY_RUN) {
            await sequelize.query(`
                CREATE TABLE EventRsvps (
                    id         INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
                    event_id   CHAR(36)     NOT NULL,
                    user_id    VARCHAR(255) NOT NULL,
                    response   ENUM('yes','no','maybe') NOT NULL,
                    createdAt  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
                    updatedAt  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                    UNIQUE KEY uq_event_rsvp_user (event_id, user_id),
                    CONSTRAINT fk_eventrsvp_event FOREIGN KEY (event_id) REFERENCES Events (id) ON DELETE CASCADE
                )
            `);
        }
    }

    const seedBot = async (id, name, handle) => {
        const [existing] = await sequelize.query(
            `SELECT id FROM Users WHERE id = :id`, { replacements: { id }, type: QueryTypes.SELECT }
        );
        if (existing) {
            console.log(`  skip  bot user ${name} (already present)`);
            return;
        }
        console.log(`  add   bot user ${name}`);
        if (!DRY_RUN) {
            await sequelize.query(
                `INSERT INTO Users (id, name, handle, is_bot, role, avatarUrl, bio, createdAt, updatedAt)
                 VALUES (:id, :name, :handle, 1, 'student', '', '', NOW(), NOW())`,
                { replacements: { id, name, handle } }
            );
        }
    };
    await seedBot(BIRTHDAY_BOT_ID, 'Birthday Bot', 'birthday_bot');
    await seedBot(EVENT_BOT_ID, 'Event Bot', 'event_bot');

    console.log(DRY_RUN ? '\nDry run complete — nothing was written.' : '\n✅ Applied.');
}

main()
    .catch((e) => { console.error('\n❌ Failed:', e.message); process.exitCode = 1; })
    .finally(() => sequelize.close());
