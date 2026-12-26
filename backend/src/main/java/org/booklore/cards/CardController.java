package org.booklore.cards;

import jakarta.validation.Valid;
import jakarta.validation.constraints.*;
import lombok.RequiredArgsConstructor;
import org.booklore.config.security.service.AuthenticationService;
import org.booklore.exception.APIException;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.util.MultiValueMap;
import org.springframework.web.bind.annotation.*;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.util.*;

@RestController
@RequestMapping("/api/v1/cards")
@RequiredArgsConstructor
public class CardController {
    private final AuthenticationService authentication;
    private final ScryfallCatalog catalog;
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final InventoryRestore restore;

    @PostMapping("/restore")
    void restore(@RequestBody JsonNode rows) {
        restore.restore(owner(), rows);
    }


    record Stack(long id, long version, JsonNode card, int quantity, String finish, String grade, String location) {}
    record Page(List<Stack> items, long copies, long stacks) {}
    record Entry(@NotNull UUID printing, @Min(1) @Max(1000000) int quantity,
                 @NotNull @Pattern(regexp = "nonfoil|foil|etched") String finish,
                 @NotNull @Pattern(regexp = "NM|LP|MP|HP|DMG|Unknown") String grade,
                 @NotNull @Size(max = 160) String location) {}

    record CardNumber(@NotBlank @Size(max = 24) String set, @NotBlank @Size(max = 64) String number) {}
    record Preview(@NotEmpty @Size(max = 500) List<@NotNull @Valid CardNumber> numbers) {}
    record Batch(@NotEmpty @Size(max = 500) List<@NotNull @Valid Entry> entries) {}

    @PostMapping("/import/preview")
    List<JsonNode> preview(@RequestBody @Valid Preview request) {
        owner();
        var args = new ArrayList<String>();
        for (var number : request.numbers()) {
            args.add(number.set());
            args.add(number.number());
        }
        String pairs = String.join(",", Collections.nCopies(request.numbers().size(), "(?,?)"));
        return db.query("SELECT metadata FROM card_printing WHERE (set_code, collector_number) IN (" + pairs + ")",
                (rs, i) -> json.readTree(rs.getString(1)), args.toArray());
    }

    @PostMapping("/import")
    @Transactional
    public void importCards(@RequestBody @Valid Batch batch) {
        long userId = owner();
        for (var entry : batch.entries()) insert(userId, entry);
    }

    record ExportRow(String scryfallId, String name, String setCode, String collectorNumber,
                     String language, String finish, String grade, String location, int quantity) {}

    @GetMapping("/export")
    List<ExportRow> export() {
        return db.query("""
                SELECT i.*, p.name, p.set_code, p.collector_number, JSON_VALUE(p.metadata,'$.lang') AS lang
                FROM card_inventory i JOIN card_printing p ON p.id=i.printing_id
                WHERE i.user_id=? ORDER BY i.id
                """, (rs, i) -> new ExportRow(rs.getString("printing_id"), rs.getString("name"),
                rs.getString("set_code"), rs.getString("collector_number"), rs.getString("lang"),
                rs.getString("finish"), rs.getString("grade"), rs.getString("location"), rs.getInt("quantity")), owner());
    }

    @GetMapping("/catalog")
    ScryfallCatalog.Status status() {
        return catalog.status();
    }

    @PostMapping("/catalog")
    @PreAuthorize("@securityUtil.isAdmin()")
    public void sync() {
        catalog.start();
    }

    @GetMapping("/search")
    List<JsonNode> search(@RequestParam String q, @RequestParam(defaultValue = "0") int page) {
        String name = q.strip();
        if (name.isEmpty()) return List.of();
        String[] parts = name.split("\\s+", 2);
        return db.query("""
                SELECT metadata FROM card_printing WHERE name LIKE ? ESCAPE '!'
                    OR (set_code=? AND collector_number=?)
                ORDER BY (set_code=? AND collector_number=?) DESC, (name=?) DESC, name, set_code, collector_number, id
                LIMIT 40 OFFSET ?
                """, (rs, i) -> json.readTree(rs.getString(1)), literal(name) + "%", parts[0],
                parts.length == 2 ? parts[1] : "", parts[0], parts.length == 2 ? parts[1] : "", name, offset(page));
    }

    private static String literal(String text) {
        return text.replace("!", "!!").replace("%", "!%").replace("_", "!_");
    }

    private static int offset(int page) {
        if (page < 0 || page > 1000000) throw new APIException("Invalid page", HttpStatus.BAD_REQUEST);
        return page * 40;
    }

    @GetMapping("/library")
    boolean hasLibrary() {
        return hasLibrary(currentUserId());
    }

    @PostMapping("/library")
    @Transactional
    public void createLibrary() {
        db.update("INSERT INTO card_library(user_id) VALUES (?) ON DUPLICATE KEY UPDATE user_id=VALUES(user_id)",
                currentUserId());
    }

    private boolean hasLibrary(long userId) {
        return Boolean.TRUE.equals(db.queryForObject(
                "SELECT EXISTS(SELECT 1 FROM card_library WHERE user_id=?)", Boolean.class, userId));
    }

    private long owner() {
        long userId = currentUserId();
        if (!hasLibrary(userId)) throw new APIException("Create a card library first", HttpStatus.NOT_FOUND);
        return userId;
    }

    private long currentUserId() {
        var user = authentication.getAuthenticatedUser();
        if (user == null || user.getId() == null || user.getId() < 1)
            throw new APIException("Sign in required", HttpStatus.UNAUTHORIZED);
        return user.getId();
    }

    private static final Map<String, String> FACETS = Map.of(
            "set", "COALESCE(JSON_VALUE(p.metadata,'$.set_name'), p.set_code)",
            "rarity", "JSON_VALUE(p.metadata,'$.rarity')",
            "type", "JSON_VALUE(p.metadata,'$.type_line')",
            "artist", "JSON_VALUE(p.metadata,'$.artist')",
            "language", "JSON_VALUE(p.metadata,'$.lang')",
            "finish", "i.finish", "condition", "i.grade", "location", "i.location");

    @GetMapping("/facets")
    Map<String, Map<String, Long>> facets() {
        var counts = new LinkedHashMap<String, Map<String, Long>>();
        var columns = new StringJoiner(", ");
        FACETS.forEach((key, column) -> {
            columns.add(column + " AS `" + key + "`");
            counts.put(key, new TreeMap<>(String.CASE_INSENSITIVE_ORDER));
        });
        db.query("SELECT i.quantity, " + columns + """
                 FROM card_inventory i JOIN card_printing p ON p.id=i.printing_id WHERE i.user_id=?
                """, rs -> {
            long quantity = rs.getLong("quantity");
            for (var group : counts.entrySet()) {
                String value = rs.getString(group.getKey());
                if (value != null) group.getValue().merge(value, quantity, Long::sum);
            }
        }, owner());
        return counts;
    }

    @GetMapping
    Page inventory(@RequestParam(defaultValue = "") String q, @RequestParam(defaultValue = "0") int page,
                   @RequestParam(defaultValue = "name") String sort,
                   @RequestParam MultiValueMap<String, String> filters) {
        String direction = filters.getFirst("direction");
        boolean descending = direction == null ? sort.equals("quantity") || sort.equals("recent") : direction.equals("desc");
        String suffix = descending ? " DESC" : " ASC";
        String order = switch (sort) {
            case "quantity" -> "i.quantity";
            case "location" -> "i.location";
            case "set" -> FACETS.get("set") + suffix + ", CAST(p.collector_number AS UNSIGNED)" + suffix + ", p.collector_number";
            case "recent" -> "i.id";
            default -> "p.name";
        };
        String filter = """
                 FROM card_inventory i JOIN card_printing p ON p.id=i.printing_id
                 WHERE i.user_id=?
                """;
        List<Object> args = new ArrayList<>();
        args.add(owner());
        if (!q.isBlank()) {
            filter += """
                    AND CONCAT_WS(' ', p.search_text, i.location, i.grade, i.finish) LIKE ? ESCAPE '!'
                    """;
            args.add("%" + literal(q.strip()) + "%");
        }
        // Only server-defined expressions enter SQL. Values within a group are alternatives.
        for (var facet : FACETS.entrySet()) {
            for (String prefix : List.of("include.", "exclude.")) {
                var values = filters.get(prefix + facet.getKey());
                if (values == null || values.isEmpty()) continue;
                String column = facet.getValue();
                String placeholders = String.join(",", Collections.nCopies(values.size(), "?"));
                filter += prefix.equals("include.") ? " AND " + column + " IN (" + placeholders + ")"
                        : " AND (" + column + " IS NULL OR " + column + " NOT IN (" + placeholders + "))";
                args.addAll(values);
            }
        }
        long[] totals = db.queryForObject("SELECT SUM(i.quantity), COUNT(*)" + filter,
                (rs, i) -> new long[]{rs.getLong(1), rs.getLong(2)}, args.toArray());
        args.add(offset(page));
        List<Stack> items = db.query("SELECT i.*, p.metadata" + filter + " ORDER BY " + order + suffix + ", i.id LIMIT 40 OFFSET ?",
                this::readStack, args.toArray());
        return new Page(items, totals[0], totals[1]);
    }

    private Stack readStack(java.sql.ResultSet rs, int row) throws java.sql.SQLException {
        return new Stack(rs.getLong("id"), rs.getLong("version"), json.readTree(rs.getString("metadata")),
                rs.getInt("quantity"), rs.getString("finish"), rs.getString("grade"), rs.getString("location"));
    }

    @GetMapping("/owned/{printing}")
    List<Stack> owned(@PathVariable UUID printing) {
        return db.query("""
                SELECT i.*, p.metadata FROM card_printing source
                JOIN card_printing p ON p.name=source.name
                JOIN card_inventory i ON i.printing_id=p.id
                WHERE source.id=? AND i.user_id=?
                  AND JSON_VALUE(p.metadata,'$.oracle_id') <=> JSON_VALUE(source.metadata,'$.oracle_id')
                ORDER BY p.set_code, p.collector_number, i.id
                """, this::readStack, printing.toString(), owner());
    }

    record Target(long id, long version) {}
    record BulkEdit(@NotEmpty @Size(max = 40) List<@NotNull @Valid Target> targets,
                    @Pattern(regexp = "NM|LP|MP|HP|DMG|Unknown") String grade,
                    @Size(max = 160) String location) {}

    @PutMapping("/bulk")
    @Transactional
    public void bulkEdit(@RequestBody @Valid BulkEdit edit) {
        if (edit.grade() == null && edit.location() == null)
            throw new APIException("Choose a field to update", HttpStatus.BAD_REQUEST);
        long user = owner();
        try {
            for (var target : edit.targets()) {
                requireChange(db.update("""
                        UPDATE card_inventory SET grade=COALESCE(?,grade), location=COALESCE(?,location), version=version+1
                        WHERE id=? AND user_id=? AND version=?
                        """, edit.grade(), edit.location() == null ? null : edit.location().strip(),
                        target.id(), user, target.version()));
            }
        } catch (DuplicateKeyException e) {
            throw new APIException("Another entry already has these details", HttpStatus.CONFLICT);
        }
    }

    private void checkFinish(Entry entry) {
        var cards = db.query("SELECT metadata FROM card_printing WHERE id=?",
                (rs, i) -> json.readTree(rs.getString(1)), entry.printing().toString());
        if (cards.isEmpty() || !ScryfallCatalog.contains(cards.getFirst().path("finishes"), entry.finish()))
            throw new APIException("Unknown printing or finish", HttpStatus.BAD_REQUEST);
    }

    record Receipt(long id, long version, int quantity, String location) {}

    @PostMapping
    @Transactional
    public Receipt add(@RequestBody @Valid Entry entry) {
        return insert(owner(), entry);
    }

    private Receipt insert(long userId, Entry entry) {
        checkFinish(entry);
        var receipt = db.queryForObject("""
                INSERT INTO card_inventory(user_id, printing_id, quantity, finish, grade, location)
                VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE quantity=quantity+VALUES(quantity), version=version+1
                RETURNING id, version, quantity, location
                """, (rs, i) -> new Receipt(rs.getLong(1), rs.getLong(2), rs.getInt(3), rs.getString(4)),
                userId, entry.printing().toString(), entry.quantity(), entry.finish(), entry.grade(), entry.location().strip());
        // Keep every merged stack editable and restorable under the same limit as an individual entry.
        if (receipt.quantity() > 1_000_000) {
            throw new APIException("Quantity exceeds the per-entry limit", HttpStatus.BAD_REQUEST);
        }
        return receipt;
    }

    @PutMapping("/{id}")
    @Transactional
    public void edit(@PathVariable long id, @RequestParam long version, @RequestBody @Valid Entry entry) {
        checkFinish(entry);
        try {
            requireChange(db.update("""
                    UPDATE card_inventory SET quantity=?, finish=?, grade=?, location=?, version=version+1
                    WHERE id=? AND user_id=? AND version=? AND printing_id=?
                    """, entry.quantity(), entry.finish(), entry.grade(), entry.location().strip(),
                    id, owner(), version, entry.printing().toString()));
        } catch (DuplicateKeyException e) {
            throw new APIException("Another entry already has these details", HttpStatus.CONFLICT);
        }
    }

    @DeleteMapping("/{id}")
    @Transactional
    public void remove(@PathVariable long id, @RequestParam long version) {
        requireChange(db.update("DELETE FROM card_inventory WHERE id=? AND user_id=? AND version=?", id, owner(), version));
    }

    private static void requireChange(int changes) {
        if (changes != 1) throw new APIException("Entry changed or unavailable", HttpStatus.CONFLICT);
    }
}
