package org.booklore.cards;

import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.booklore.exception.APIException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.io.*;
import java.net.URI;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.zip.GZIPInputStream;

@Service
@Slf4j
@RequiredArgsConstructor
class ScryfallCatalog {
    private final JdbcTemplate db;
    private final ObjectMapper json;
    private final TransactionTemplate transactions;
    private final AtomicBoolean running = new AtomicBoolean();
    private volatile boolean failed;
    private final HttpClient client = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(15)).build();

    record Status(boolean running, boolean failed, int count, String lastSync) {}

    Status status() {
        return db.query("SELECT * FROM card_sync WHERE provider='scryfall'", rs ->
                rs.next() ? new Status(running.get(), failed, rs.getInt("printing_count"), rs.getString("synced_at"))
                        : new Status(running.get(), failed, 0, null));
    }

    synchronized void start() {
        if (running.get()) return;
        if (Boolean.TRUE.equals(db.queryForObject("""
                SELECT EXISTS(SELECT 1 FROM card_sync WHERE provider='scryfall'
                  AND synced_at > NOW() - INTERVAL 1 DAY)
                """, Boolean.class))) {
            throw new APIException("Catalog already synced within 24 hours", HttpStatus.CONFLICT);
        }
        running.set(true);
        failed = false;
        Thread.startVirtualThread(() -> {
            try {
                String url;
                try (var input = download(URI.create("https://api.scryfall.com/bulk-data/default-cards"))) {
                    url = json.readTree(input).path("jsonl_download_uri").asString("");
                }
                URI uri = URI.create(url);
                if (!"https".equals(uri.getScheme()) || !"data.scryfall.io".equals(uri.getHost())) {
                    throw new IOException("Unexpected Scryfall bulk URL");
                }
                try (var stream = download(uri);
                     var gzip = new GZIPInputStream(stream);
                     var reader = new BufferedReader(new InputStreamReader(gzip, StandardCharsets.UTF_8))) {
                    importCards(reader);
                }
            } catch (Exception e) {
                failed = true;
                log.error("Card catalog update failed", e);
            } finally {
                running.set(false);
            }
        });
    }

    private InputStream download(URI uri) throws IOException, InterruptedException {
        var request = HttpRequest.newBuilder(uri).timeout(Duration.ofMinutes(10))
                .header("User-Agent", "GrimmoryCards/0.1")
                .header("Accept", "application/json, */*;q=0.8").build();
        var response = client.send(request, HttpResponse.BodyHandlers.ofInputStream());
        if (response.statusCode() != 200) {
            response.body().close();
            if (response.statusCode() == 429) Thread.sleep(Duration.ofSeconds(30));
            throw new IOException("Scryfall HTTP " + response.statusCode());
        }
        return response.body();
    }

    // Batches are replayable. Never delete a printing that may still have owners.
    void importCards(BufferedReader reader) throws IOException {
        var batch = new ArrayList<Object[]>(250);
        int count = 0;
        for (String line; (line = reader.readLine()) != null;) {
            if (line.isBlank()) continue;
            JsonNode card = json.readTree(line);
            if (!contains(card.path("games"), "paper")) continue;
            var metadata = json.createObjectNode();
            for (String field : FIELDS) {
                if (card.hasNonNull(field)) metadata.set(field, card.get(field));
            }
            batch.add(new Object[]{UUID.fromString(card.path("id").asString()).toString(),
                    card.path("name").asString(), card.path("set").asString(),
                    card.path("collector_number").asString(), metadata.toString()});
            count++;
            if (batch.size() == 250) flush(batch);
        }
        if (count == 0) throw new IOException("Empty Scryfall catalog");
        if (!batch.isEmpty()) flush(batch);
        int printingCount = count;
        transactions.executeWithoutResult(status -> db.update("""
                INSERT INTO card_sync VALUES ('scryfall', NOW(), ?)
                ON DUPLICATE KEY UPDATE synced_at=NOW(), printing_count=VALUES(printing_count)
                """, printingCount));
    }

    static boolean contains(JsonNode array, String value) {
        for (var entry : array) if (value.equals(entry.asString())) return true;
        return false;
    }

    private void flush(List<Object[]> rows) {
        transactions.executeWithoutResult(status -> db.batchUpdate("""
                INSERT INTO card_printing (id,name,set_code,collector_number,metadata) VALUES (?,?,?,?,?)
                ON DUPLICATE KEY UPDATE name=VALUES(name), set_code=VALUES(set_code),
                  collector_number=VALUES(collector_number), metadata=VALUES(metadata)
                """, rows));
        rows.clear();
    }

    private static final String[] FIELDS = """
            id oracle_id name set set_name collector_number rarity mana_cost cmc colors color_identity type_line artist lang
            oracle_text flavor_text keywords released_at image_uris card_faces finishes scryfall_uri""".split("\\s+");
}
