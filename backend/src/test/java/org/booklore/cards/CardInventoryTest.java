package org.booklore.cards;

import com.zaxxer.hikari.HikariDataSource;
import org.booklore.config.security.service.AuthenticationService;
import org.booklore.exception.APIException;
import org.booklore.model.dto.BookLoreUser;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.context.annotation.AnnotationConfigApplicationContext;
import org.springframework.transaction.annotation.EnableTransactionManagement;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.testcontainers.mariadb.MariaDBContainer;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

import java.io.*;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

@Tag("database")
class CardInventoryTest {
    private static final UUID ID = UUID.fromString("11111111-2222-3333-4444-555555555555");
    private static final String CARDS = """
            {"games":["arena"]}
            {"id":"%s","games":["paper"],"name":"Example","set":"tst","set_name":"Test Edition","colors":["U","R"],"color_identity":["U","R","G"],"cmc":3.0,"released_at":"2025-01-01","type_line":"Legendary Creature — Elf Wizard // Artifact — Equipment","collector_number":"001a","finishes":["nonfoil","foil"],"card_faces":[{"name":"Front"},{"name":"Back"}]}
            """.formatted(ID);

    @EnableTransactionManagement
    static class TransactionConfig {}

    @Test
    void personalInventory() throws IOException {
        try (var maria = new MariaDBContainer("mariadb:11.4"); var source = new HikariDataSource()) {
            maria.start();
            source.setJdbcUrl(maria.getJdbcUrl());
            source.setUsername(maria.getUsername());
            source.setPassword(maria.getPassword());
            source.setAutoCommit(false);
            try (var context = new AnnotationConfigApplicationContext()) {
                verifyInventory(source, context);
            }
        }
    }

    void verifyInventory(HikariDataSource source, AnnotationConfigApplicationContext context) throws IOException {
        var db = new JdbcTemplate(source);
        db.execute("CREATE TABLE users (id BIGINT PRIMARY KEY)");
        var manager = new DataSourceTransactionManager(source);
        var transactions = new TransactionTemplate(manager);
        transactions.executeWithoutResult(status -> db.execute("INSERT INTO users VALUES (1),(2),(3)"));
        new ResourceDatabasePopulator(new ClassPathResource("db/migration/V150_1__Card_collection.sql")).execute(source);
        var mapper = new ObjectMapper();
        var catalog = new ScryfallCatalog(db, mapper, transactions);
        catalog.importCards(new BufferedReader(new StringReader(CARDS)));
        assertEquals(1, catalog.status().count());
        transactions.executeWithoutResult(status -> db.update("INSERT INTO card_inventory(user_id,printing_id,finish,grade,location,quantity) VALUES(3,?,'foil','NM','Box',4)", ID.toString()));
        new ResourceDatabasePopulator(new ClassPathResource("db/migration/V150_2__Opt_in_card_library.sql")).execute(source);

        var auth = mock(AuthenticationService.class);
        var user = BookLoreUser.builder().id(1L).build();
        when(auth.getAuthenticatedUser()).thenReturn(user);
        var restore = new InventoryRestore(db, transactions);
        context.register(TransactionConfig.class);
        context.registerBean(DataSourceTransactionManager.class, () -> manager);
        context.registerBean(CardController.class, () -> new CardController(auth, catalog, db, mapper, restore));
        context.refresh();
        var api = context.getBean(CardController.class);
        assertEquals("Back", api.search("tst 001a", 0).getFirst().at("/card_faces/1/name").asString());
        assertTrue(api.search("%", 0).isEmpty());
        var add = new CardController.Entry(ID, 2, "nonfoil", "NM", "Box 1");
        var filters = new LinkedMultiValueMap<String, String>();
        user.setId(3L);
        assertTrue(api.hasLibrary());
        assertEquals(4, api.inventory("", 0, "name", filters).copies());
        user.setId(1L);
        assertFalse(api.hasLibrary());
        assertThrows(APIException.class, () -> api.add(add));
        assertThrows(APIException.class, () -> api.inventory("", 0, "name", filters));
        api.createLibrary();
        api.createLibrary();
        assertTrue(api.hasLibrary());
        var matches = api.preview(new CardController.Preview(java.util.List.of(
                new CardController.CardNumber("tst", "001a"), new CardController.CardNumber("tst", "001"))));
        assertEquals(1, matches.size());
        assertEquals(ID.toString(), matches.getFirst().path("id").asString());
        var invalid = new CardController.Entry(ID, 1, "etched", "LP", "");
        assertThrows(APIException.class, () -> api.importCards(new CardController.Batch(java.util.List.of(add, invalid))));
        assertTrue(api.export().isEmpty());
        api.importCards(new CardController.Batch(java.util.List.of(add, add)));
        var imported = api.inventory("", 0, "name", filters).items().getFirst();
        assertEquals(4, imported.quantity());
        assertEquals(4L, api.facets().get("set").get("Test Edition"));
        filters.add("include.set", "Test Edition");
        filters.add("include.finish", "foil");
        assertEquals(0, api.inventory("", 0, "name", filters).copies());
        filters.add("include.finish", "nonfoil");
        assertEquals(4, api.inventory("Example", 0, "name", filters).copies());
        filters.add("exclude.location", "Box 1");
        assertEquals(0, api.inventory("", 0, "name", filters).stacks());
        filters.clear();
        var facets = api.facets();
        assertEquals(4L, facets.get("color").get("U"));
        assertEquals(4L, facets.get("identity").get("G"));
        assertEquals(4L, facets.get("subtype").get("Equipment"));
        assertEquals(4L, facets.get("cardType").get("Creature"));
        filters.add("include.color", "R");
        filters.add("exclude.identity", "W");
        filters.add("include.subtype", "Elf");
        filters.add("include.year", "2025");
        filters.add("include.mana", "3");
        filters.add("include.assigned", "Assigned");
        filters.add("include.copies", "Multiple copies");
        assertEquals(4, api.inventory("", 0, "name", filters).copies());
        filters.add("exclude.color", "U");
        assertEquals(0, api.inventory("", 0, "name", filters).copies());
        filters.clear();
        var target = new CardController.Target(imported.id(), imported.version());
        assertThrows(APIException.class, () -> api.bulkEdit(new CardController.BulkEdit(
                java.util.List.of(target, target), "NM", "Moved", null)));
        assertEquals("Box 1", api.owned(ID).getFirst().location());
        api.bulkEdit(new CardController.BulkEdit(java.util.List.of(target), null, "Moved", "foil"));
        var moved = api.owned(ID).getFirst();
        assertEquals("Moved", moved.location());
        assertEquals("foil", moved.finish());
        assertEquals(1, api.owned(ID).size());
        assertThrows(APIException.class, () -> api.bulkEdit(new CardController.BulkEdit(
                java.util.List.of(new CardController.Target(moved.id(), moved.version())), null, null, "etched")));
        var extra = api.add(new CardController.Entry(ID, 1, "foil", "NM", "Second"));
        assertEquals(new CardController.SetProgress("tst", "Test Edition", 1, 1, 5), api.sets().getFirst());
        catalog.importCards(new BufferedReader(new StringReader(CARDS.replace(ID.toString(), UUID.randomUUID().toString())
                .replace("001a", "002").replace("Example", "Another"))));
        assertEquals(new CardController.SetProgress("tst", "Test Edition", 1, 2, 5), api.sets().getFirst());
        filters.set("setCode", "other");
        assertEquals(0, api.inventory("", 0, "name", filters).stacks());
        filters.set("setCode", "tst");
        filters.set("direction", "asc");
        assertEquals(1, api.inventory("", 0, "quantity", filters).items().getFirst().quantity());
        filters.set("direction", "desc");
        assertEquals(4, api.inventory("", 0, "quantity", filters).items().getFirst().quantity());
        assertEquals(2, api.inventory("", 0, "set", filters).stacks());
        filters.clear();
        api.remove(extra.id(), extra.version());
        api.remove(moved.id(), moved.version());
        var first = api.add(add);
        var second = api.add(add);
        assertEquals(4, second.quantity());
        assertEquals(first.id(), second.id());
        assertThrows(APIException.class, () -> api.remove(first.id(), first.version()));
        var row = api.inventory("", 0, "name", filters).items().getFirst();
        assertEquals(4, row.quantity());
        assertThrows(APIException.class, () -> api.add(new CardController.Entry(ID, 1, "etched", "LP", "")));
        assertEquals("001a", api.export().getFirst().collectorNumber());
        user.setId(2L);
        assertFalse(api.hasLibrary());
        api.createLibrary();
        assertTrue(api.export().isEmpty());
        assertTrue(api.sets().isEmpty());
        assertEquals(0, api.inventory("", 0, "name", filters).copies());
        assertThrows(APIException.class, () -> api.remove(row.id(), row.version()));
        assertThrows(APIException.class, () -> api.edit(row.id(), row.version(), add));
        api.add(add);
        user.setId(1L);
        api.edit(row.id(), row.version(), new CardController.Entry(ID, 3, "foil", "LP", "Box 2"));
        assertThrows(APIException.class, () -> api.edit(row.id(), row.version(), add));
        catalog.importCards(new BufferedReader(new StringReader(CARDS.replace("Example", "Renamed"))));
        var saved = api.inventory("Box 2", 0, "location", filters).items().getFirst();
        assertEquals(3, saved.quantity());
        assertEquals("Renamed", saved.card().path("name").asString());
        var backup = mapper.readTree(mapper.writeValueAsString(api.export()));
        assertThrows(APIException.class, () -> api.restore(backup));
        api.remove(saved.id(), saved.version());
        var original = (ObjectNode) backup.get(0);
        var missing = original.deepCopy();
        missing.put("scryfallId", UUID.randomUUID().toString());
        assertThrows(APIException.class, () -> api.restore(mapper.createArrayNode().add(backup.get(0)).add(missing)));
        assertTrue(api.export().isEmpty());
        assertThrows(APIException.class, () -> api.restore(mapper.createArrayNode().add(backup.get(0)).add(backup.get(0))));
        assertTrue(api.export().isEmpty());
        var many = mapper.createArrayNode();
        for (int n = 0; n < 501; n++) {
            many.add(original.deepCopy().put("location", "Box " + n));
        }
        ((ObjectNode) many.get(500)).put("finish", "etched");
        assertThrows(APIException.class, () -> api.restore(many));
        assertTrue(api.export().isEmpty());
        api.restore(backup);
        assertEquals(backup, mapper.readTree(mapper.writeValueAsString(api.export())));
        var restored = api.inventory("", 0, "name", filters).items().getFirst();
        api.remove(restored.id(), restored.version());
        assertEquals(0, api.inventory("", 0, "name", filters).stacks());
        api.importJson(backup);
        api.importJson(backup);
        assertEquals(backup, mapper.readTree(mapper.writeValueAsString(api.export())));
        var changed = original.deepCopy().put("quantity", 7);
        var separate = original.deepCopy().put("location", "Binder");
        api.importJson(mapper.createArrayNode().add(changed).add(separate));
        api.importJson(backup);
        var merged = api.inventory("", 0, "name", filters);
        assertEquals(2, merged.stacks());
        assertEquals(10, merged.copies());
        assertEquals(1, api.inventory("Box 2", 0, "name", filters).items().getFirst().version());
        assertThrows(APIException.class, () -> api.importJson(many));
        assertEquals(merged, api.inventory("", 0, "name", filters));
        var targets = merged.items().stream().map(item -> new CardController.Target(item.id(), item.version())).toList();
        var stale = new CardController.Target(targets.getLast().id(), targets.getLast().version() + 1);
        assertThrows(APIException.class, () -> api.bulkDelete(new CardController.BulkDelete(
                java.util.List.of(targets.getFirst(), stale))));
        assertEquals(merged, api.inventory("", 0, "name", filters));
        user.setId(2L);
        assertThrows(APIException.class, () -> api.bulkDelete(new CardController.BulkDelete(targets)));
        user.setId(1L);
        api.bulkDelete(new CardController.BulkDelete(targets));
        assertTrue(api.export().isEmpty());
        assertTrue(api.hasLibrary());
    }
}
