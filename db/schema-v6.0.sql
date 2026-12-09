-- Searching customers by remark: look a customer's remarks up by name, type and date.
CREATE INDEX IF NOT EXISTS followups_user_type_idx ON followups (LOWER(username), action_type, action_date DESC);
CREATE INDEX IF NOT EXISTS remark_events_user_type_idx ON remark_events (LOWER(username), action_type, action_date DESC);
