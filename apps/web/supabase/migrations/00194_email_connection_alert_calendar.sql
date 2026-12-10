-- Id of the "Agent Runway" Outlook calendar that holds phone alerts.
ALTER TABLE email_connections ADD COLUMN IF NOT EXISTS alert_calendar_id text;
