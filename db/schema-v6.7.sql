-- v6.7: official WhatsApp numbers (Cloud API through a vendor), next to the QR-linked ones.
--
-- A session now has a provider: 'qr' (linked phone, Baileys) or 'cloud' (official API).
-- The API key, phone number id and webhook secret are NOT stored here: they live in the
-- server's environment (WA_CLOUD_*).

ALTER TABLE whatsapp_sessions ADD COLUMN IF NOT EXISTS provider TEXT NOT NULL DEFAULT 'qr';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whatsapp_sessions_provider_chk') THEN
    ALTER TABLE whatsapp_sessions ADD CONSTRAINT whatsapp_sessions_provider_chk CHECK (provider IN ('qr','cloud'));
  END IF;
END $$;

-- A template the official API may send. cloud_name is the name approved by Meta;
-- body stays the readable text with {1}, {2} for the values.
ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS cloud_name TEXT;
ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS cloud_language TEXT;
ALTER TABLE whatsapp_templates ADD COLUMN IF NOT EXISTS cloud_status TEXT;

-- Which template an outgoing message used (null for free text).
ALTER TABLE whatsapp_messages ADD COLUMN IF NOT EXISTS template_name TEXT;

-- The 24-hour window asks "when did this customer last write to this number?".
CREATE INDEX IF NOT EXISTS whatsapp_messages_inbound_idx
  ON whatsapp_messages (session_id, number, message_at DESC) WHERE direction = 'in';

-- Every call the vendor makes to our webhook, as received. For finding problems and replaying.
CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
  id BIGSERIAL PRIMARY KEY,
  session_id INTEGER REFERENCES whatsapp_sessions(id) ON DELETE SET NULL,
  payload JSONB NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  error TEXT
);
CREATE INDEX IF NOT EXISTS whatsapp_webhook_events_received_idx ON whatsapp_webhook_events (received_at DESC);
