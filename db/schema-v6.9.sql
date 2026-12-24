-- v6.9: a built-in "WhatsApp Support" role for a back-office person who only
-- reads and answers WhatsApp chats (every customer's chat) and sees nothing else.
-- Made once; after that it is an ordinary role the Roles screen can change.
INSERT INTO roles (key, name, description, permissions, takes_customers, built_in, locked)
VALUES ('whatsapp_support', 'WhatsApp Support',
        'Back office. Sees and answers every WhatsApp chat. No other pages.',
        '{whatsapp,whatsapp.send,whatsapp.all}', FALSE, TRUE, FALSE)
ON CONFLICT (key) DO NOTHING;
