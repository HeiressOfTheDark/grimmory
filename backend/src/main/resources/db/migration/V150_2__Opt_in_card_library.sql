CREATE TABLE card_library (
    user_id BIGINT PRIMARY KEY,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- Preserve collections from the initial release without enrolling other users.
INSERT INTO card_library (user_id)
SELECT DISTINCT user_id FROM card_inventory;
