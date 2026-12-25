CREATE TABLE card_printing (
    id CHAR(36) CHARACTER SET ascii PRIMARY KEY,
    name VARCHAR(512) NOT NULL,
    set_code VARCHAR(24) NOT NULL,
    collector_number VARCHAR(64) NOT NULL,
    metadata JSON NOT NULL,
    search_text TEXT AS (CONCAT_WS(' ', name, set_code, collector_number,
        JSON_VALUE(metadata,'$.set_name'), JSON_VALUE(metadata,'$.artist'),
        JSON_VALUE(metadata,'$.type_line'), JSON_VALUE(metadata,'$.rarity'),
        JSON_VALUE(metadata,'$.mana_cost'))) PERSISTENT,
    INDEX card_name (name),
    INDEX card_number (set_code, collector_number)
);

CREATE TABLE card_inventory (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    user_id BIGINT NOT NULL,
    printing_id CHAR(36) CHARACTER SET ascii NOT NULL,
    finish VARCHAR(16) NOT NULL,
    grade VARCHAR(12) NOT NULL,
    location VARCHAR(160) NOT NULL,
    quantity INT NOT NULL CHECK (quantity > 0),
    version BIGINT NOT NULL DEFAULT 0,
    UNIQUE KEY card_stack (user_id, printing_id, finish, grade, location),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (printing_id) REFERENCES card_printing(id)
);

CREATE TABLE card_sync (
    provider VARCHAR(32) PRIMARY KEY,
    synced_at TIMESTAMP NOT NULL,
    printing_count INT NOT NULL
);
