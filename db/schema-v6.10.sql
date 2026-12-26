-- v6.10: a number can be switched off. Off = nobody can send from it; incoming
-- messages are still saved. Everything starts switched on.
ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;
