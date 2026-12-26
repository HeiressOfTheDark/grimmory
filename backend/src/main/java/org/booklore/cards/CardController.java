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

    @PostMapping("/import/json")
    void importJson(@RequestBody JsonNode rows) {
        restore.merge(owner(), rows);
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

    record SetProgress(String code, String name, long owned, long total, long copies) {}

    @GetMapping("/sets")
    List<SetProgress> sets() {
        // Count collector numbers once across languages, finishes and storage locations.
        return db.query("""
                SELECT held.code, held.name, held.owned, COUNT(DISTINCT catalog.collector_number) total, held.copies
                FROM (
                    SELECT p.set_code code, MAX(JSON_VALUE(p.metadata,'$.set_name')) name,
                           COUNT(DISTINCT p.collector_number) owned, SUM(i.quantity) copies
                    FROM card_inventory i JOIN card_printing p ON p.id=i.printing_id
                    WHERE i.user_id=? GROUP BY p.set_code
                ) held JOIN card_printing catalog ON catalog.set_code=held.code
                GROUP BY held.code, held.name, held.owned, held.copies ORDER BY held.name, held.code
                """, (rs, i) -> new SetProgress(rs.getString("code"), rs.getString("name"),
                rs.getLong("owned"), rs.getLong("total"), rs.getLong("copies")), owner());
    }

    private static final Map<String, String> FACETS = new LinkedHashMap<>();
    private static final Set<String> TOKENS = Set.of("color", "identity", "cardType", "subtype");

    private static String colors(String path) {
        String json = "JSON_QUERY(p.metadata,'" + path + "')";
        if (path.equals("$.colors")) {
            json = "COALESCE(" + json + ", JSON_MERGE_PRESERVE(JSON_QUERY(p.metadata,'$.card_faces[0].colors'),"
                    + " JSON_QUERY(p.metadata,'$.card_faces[1].colors')))";
        }
        return "CASE WHEN JSON_LENGTH(" + json + ")=0 THEN 'C' ELSE REGEXP_REPLACE(" + json + ", '[^WUBRG]+', ' ') END";
    }

    private static String subtype(String face) {
        return "IF(INSTR(" + face + ", ' — '), SUBSTRING_INDEX(" + face + ", ' — ', -1), '')";
    }

    static {
        String type = "JSON_VALUE(p.metadata,'$.type_line')";
        FACETS.put("set", "COALESCE(JSON_VALUE(p.metadata,'$.set_name'), p.set_code)");
        FACETS.put("rarity", "JSON_VALUE(p.metadata,'$.rarity')");
        FACETS.put("type", type);
        String front = "SUBSTRING_INDEX(" + type + ", ' // ', 1)";
        String back = "SUBSTRING_INDEX(" + type + ", ' // ', -1)";
        FACETS.put("cardType", "CONCAT_WS(' ', SUBSTRING_INDEX(" + front + ", ' — ', 1), SUBSTRING_INDEX(" + back + ", ' — ', 1))");
        FACETS.put("subtype", "CONCAT_WS(' ', " + subtype(front) + ", " + subtype(back) + ")");
        FACETS.put("color", colors("$.colors"));
        FACETS.put("identity", colors("$.color_identity"));
        FACETS.put("mana", "CAST(JSON_VALUE(p.metadata,'$.cmc') AS DECIMAL(10,2)) + 0e0");
        FACETS.put("year", "LEFT(JSON_VALUE(p.metadata,'$.released_at'),4)");
        FACETS.put("artist", "JSON_VALUE(p.metadata,'$.artist')");
        FACETS.put("language", "JSON_VALUE(p.metadata,'$.lang')");
        FACETS.put("finish", "i.finish");
        FACETS.put("condition", "i.grade");
        FACETS.put("location", "i.location");
        FACETS.put("assigned", "IF(i.location='', 'Unassigned', 'Assigned')");
        FACETS.put("copies", """
                IF(i.quantity>1 OR EXISTS(SELECT 1 FROM card_inventory other
                    WHERE other.user_id=i.user_id AND other.printing_id=i.printing_id AND other.id<>i.id),
                    'Multiple copies', 'Single copy')
                """);
    }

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
                if (value == null) continue;
                if (TOKENS.contains(group.getKey())) {
                    for (String token : new HashSet<>(Arrays.asList(value.split(" +")))) {
                        if (!token.isBlank()) group.getValue().merge(token, quantity, Long::sum);
                    }
                } else group.getValue().merge(value, quantity, Long::sum);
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
        String code = filters.getFirst("setCode");
        if (code != null) {
            filter += " AND p.set_code=?";
            args.add(code);
        }
        // Only server-defined expressions enter SQL. Values within a group are alternatives.
        for (var facet : FACETS.entrySet()) {
            for (String prefix : List.of("include.", "exclude.")) {
                var values = filters.get(prefix + facet.getKey());
                if (values == null || values.isEmpty()) continue;
                String column = facet.getValue();
                if (TOKENS.contains(facet.getKey())) {
                    String match = "LOCATE(CONCAT(' ', ?, ' '), CONCAT(' ', COALESCE(" + column + ", ''), ' '))>0";
                    filter += prefix.equals("include.") ? " AND (" : " AND NOT (";
                    filter += String.join(" OR ", Collections.nCopies(values.size(), match)) + ")";
                    args.addAll(values);
                    continue;
                }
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
    record BulkDelete(@NotEmpty @Size(max = 500) List<@NotNull @Valid Target> targets) {}

    @PostMapping("/bulk/delete")
    @Transactional
    public void bulkDelete(@RequestBody @Valid BulkDelete request) {
        var args = new ArrayList<Long>();
        args.add(owner());
        for (var target : request.targets()) {
            args.add(target.id());
            args.add(target.version());
        }
        String pairs = String.join(",", Collections.nCopies(request.targets().size(), "(?,?)"));
        int deleted = db.update("DELETE FROM card_inventory WHERE user_id=? AND (id, version) IN (" + pairs + ")",
                args.toArray());
        if (deleted != request.targets().size()) {
            throw new APIException("Selection changed or unavailable", HttpStatus.CONFLICT);
        }
    }

    record BulkEdit(@NotEmpty @Size(max = 500) List<@NotNull @Valid Target> targets,
                    @Pattern(regexp = "NM|LP|MP|HP|DMG|Unknown") String grade,
                    @Size(max = 160) String location,
                    @Pattern(regexp = "nonfoil|foil|etched") String finish) {}

    @PutMapping("/bulk")
    @Transactional
    public void bulkEdit(@RequestBody @Valid BulkEdit edit) {
        if (edit.grade() == null && edit.location() == null && edit.finish() == null)
            throw new APIException("Choose a field to update", HttpStatus.BAD_REQUEST);
        long user = owner();
        try {
            for (var target : edit.targets()) {
                requireChange(db.update("""
                        UPDATE card_inventory SET grade=COALESCE(?,grade), location=COALESCE(?,location),
                            finish=COALESCE(?,finish), version=version+1
                        WHERE id=? AND user_id=? AND version=? AND (? IS NULL OR EXISTS(
                            SELECT 1 FROM card_printing p WHERE p.id=card_inventory.printing_id
                            AND JSON_CONTAINS(p.metadata, JSON_QUOTE(?), '$.finishes')))
                        """, edit.grade(), edit.location() == null ? null : edit.location().strip(),
                        edit.finish(), target.id(), user, target.version(), edit.finish(), edit.finish()));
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
