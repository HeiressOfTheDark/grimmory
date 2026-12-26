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
import java.util.Collections;
import java.util.HashSet;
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
        apply(owner, rows, false);
    }

    void merge(long owner, JsonNode rows) {
        apply(owner, rows, true);
    }

    private void apply(long owner, JsonNode rows, boolean merge) {
        if (!rows.isArray() || rows.isEmpty() || rows.size() > 100_000) throw invalid();
        try {
            transactions.executeWithoutResult(status -> {
                // Serialize competing restores even when there are no inventory rows to lock.
                db.queryForObject("SELECT id FROM users WHERE id=? FOR UPDATE", Long.class, owner);
                if (!merge && count(owner) != 0) {
                    throw new APIException("Only empty collections can be restored", HttpStatus.CONFLICT);
                }
                var batch = new ArrayList<Object[]>(500);
                for (var row : rows) {
                    batch.add(parse(owner, row));
                    if (batch.size() == 500) insert(batch, merge);
                }
                if (!batch.isEmpty()) insert(batch, merge);
            });
        } catch (DataIntegrityViolationException invalidRow) {
            throw invalid();
        }
    }

    private long count(long owner) {
        return db.queryForObject("SELECT COUNT(*) FROM card_inventory WHERE user_id=?", Long.class, owner);
    }

    private record PrintingFinish(String id, String finish) {}

    private void insert(List<Object[]> batch, boolean merge) {
        // Validate just the imported printings, independent of existing inventory.
        var pairs = new HashSet<PrintingFinish>();
        for (var row : batch) pairs.add(new PrintingFinish((String) row[5], (String) row[2]));
        var args = new ArrayList<String>();
        for (var pair : pairs) {
            args.add(pair.id());
            args.add(pair.finish());
        }
        String requested = String.join(" UNION ALL ", Collections.nCopies(pairs.size(), "SELECT ? AS id, ? AS finish"));
        long valid = db.queryForObject("SELECT COUNT(*) FROM (" + requested + ") requested "
                + "JOIN card_printing p ON p.id=requested.id "
                + "WHERE JSON_CONTAINS(p.metadata, JSON_QUOTE(requested.finish), '$.finishes')",
                Long.class, args.toArray());
        if (valid != pairs.size()) throw invalid();

        // MariaDB evaluates assignments left to right. Compare before updating quantity.
        String onDuplicate = merge ? """
                ON DUPLICATE KEY UPDATE
                    version=version+IF(VALUES(quantity)>quantity,1,0),
                    quantity=GREATEST(quantity,VALUES(quantity))
                """ : "";
        db.batchUpdate("""
                INSERT INTO card_inventory(user_id, quantity, finish, grade, location, printing_id)
                VALUES(?,?,?,?,?,?)
                """ + onDuplicate, batch);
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
