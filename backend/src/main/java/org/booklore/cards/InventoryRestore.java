package org.booklore.cards;

import lombok.RequiredArgsConstructor;
import org.booklore.exception.APIException;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;

import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;

@Service
@RequiredArgsConstructor
class InventoryRestore {
    private static final Set<String> GRADES = Set.of("Unknown", "NM", "LP", "MP", "HP", "DMG");
    private static final Set<String> FINISHES = Set.of("nonfoil", "foil", "etched");
    private final JdbcTemplate db;
    private final TransactionTemplate transactions;

    void restore(long owner, JsonNode rows) {
        if (!rows.isArray() || rows.isEmpty() || rows.size() > 100_000) throw invalid();
        try {
            transactions.executeWithoutResult(status -> {
                // Serialize competing restores even when there are no inventory rows to lock.
                db.queryForObject("SELECT id FROM users WHERE id=? FOR UPDATE", Long.class, owner);
                if (count(owner) != 0) {
                    throw new APIException("Only empty collections can be restored", HttpStatus.CONFLICT);
                }
                var batch = new ArrayList<Object[]>(500);
                for (var row : rows) {
                    batch.add(parse(owner, row));
                    if (batch.size() == 500) insert(batch);
                }
                if (!batch.isEmpty()) insert(batch);

                // Check finishes in one query before commit. Foreign keys enforce printing identity.
                long valid = db.queryForObject("""
                        SELECT COUNT(*) FROM card_inventory i JOIN card_printing p ON p.id=i.printing_id
                        WHERE i.user_id=? AND JSON_CONTAINS(p.metadata, JSON_QUOTE(i.finish), '$.finishes')
                        """, Long.class, owner);
                if (valid != rows.size()) throw invalid();
            });
        } catch (DataIntegrityViolationException invalidRow) {
            throw invalid();
        }
    }

    private long count(long owner) {
        return db.queryForObject("SELECT COUNT(*) FROM card_inventory WHERE user_id=?", Long.class, owner);
    }

    private void insert(List<Object[]> batch) {
        db.batchUpdate("""
                INSERT INTO card_inventory(user_id, quantity, finish, grade, location, printing_id)
                VALUES(?,?,?,?,?,?)
                """, batch);
        batch.clear();
    }

    private static Object[] parse(long owner, JsonNode row) {
        var quantity = row.path("quantity");
        if (!quantity.isIntegralNumber() || !quantity.canConvertToInt()
                || quantity.asInt() < 1 || quantity.asInt() > 1_000_000) throw invalid();
        String id = text(row, "scryfallId");
        try {
            if (!UUID.fromString(id).toString().equalsIgnoreCase(id)) throw invalid();
        } catch (IllegalArgumentException e) {
            throw invalid();
        }
        String finish = text(row, "finish");
        String grade = text(row, "grade");
        String location = text(row, "location").strip();
        if (!FINISHES.contains(finish) || !GRADES.contains(grade) || location.length() > 160) throw invalid();
        return new Object[]{owner, quantity.asInt(), finish, grade, location, id.toLowerCase(java.util.Locale.ROOT)};
    }

    private static String text(JsonNode row, String key) {
        if (!row.path(key).isString()) throw invalid();
        return row.path(key).asString();
    }

    private static APIException invalid() {
        return new APIException("Invalid, duplicate or unavailable inventory entry", HttpStatus.BAD_REQUEST);
    }
}
