# Magic card collections

Magic is opt-in. Under **Libraries**, select **+** and choose **Magic: The Gathering** as the library type, then select **Create**. Books remain the default for book library managers. Other users can create only their own private Magic library through this dialog. Each user can have one Magic library. After creation it appears under **Libraries → Magic: The Gathering** at `/cards/mtg`, even when empty. The sidebar entry opens a dedicated card page. It creates no book library, filesystem path, ISBN, or scan job. Every authenticated user can manage their own inventory independently of book library permissions. Deleting a user also deletes that user's inventory.

## First use

1. An administrator downloads the shared catalog once via **Download Scryfall catalog** inside their Magic library or by sending an authenticated `POST /api/v1/cards/catalog` without creating a personal library. Keep the application pod running. You can leave the page during import.
2. After the catalog is ready, choose **Add Physical Card**. Enter a name prefix or a set code and collector number such as `m11 149`. If the search finds one result it opens automatically. Verify the artwork and printing before saving.
3. Enter quantity, finish, condition and a box label. For a stack from one set, enter its code once in **Set (optional)** and type just the collector number for each card. A unique match focuses quantity. **Save & add another** remembers the box, condition and preferred finish. A single available finish applies only to that printing. The collection list refreshes when you leave rapid entry.
   **Undo last addition** removes the last batch of copies, even when it merged into an existing entry. It is available during the current rapid entry session. If the entry has changed since the save, reload and check the count manually.
4. Matching entries increment atomically. A different printing, finish, condition or box gets a separate entry. Location comparison follows the database collation. Select an entry to edit or remove it. Edits that collide with another entry are rejected. Reload after a conflict.
5. **Export all JSON** downloads the current user's complete inventory, including Scryfall IDs, string collector numbers and ownership details, regardless of the current filter. Store a copy outside the cluster. The export covers inventory, not artwork, catalog data or account settings.

## Browse and update your collection

Choose **Sets** to see expansions you own. Search by set code or name and select an expansion to browse its cards. Completion compares distinct collector numbers with the local paper catalog for that set, including variants. Extra languages, finishes and copies of one number count once. The copy total includes all of them. Set symbols load from Scryfall when available.

Use **Filter** to include or exclude metadata values. Card color and color identity are separate. The copies filter counts a printing across finishes and locations in your collection.

Select cards in Grid or Table to edit up to 500 entries across pages. **Select page** toggles the current page. Changing the search, sort or filters clears the selection. Choose a shared finish, condition or location and press **Apply**. A blank location with **Change location** checked unassigns the cards. A stale entry or a change that would merge stacks cancels the entire edit.

**Delete selected** removes every copy in the selected entries across pages. Review the entry and card counts before confirming. If any entry has changed or is no longer available, nothing is deleted. Deletion has no undo.

## Recover a collection

Sign into the intended account and download the Scryfall catalog if needed. In Grid or Table, open **Collection options** and choose **Import JSON**. Select a file from **Export all JSON** and confirm the entry count. Import works with empty and populated collections, even when filters are active.

Matching printings with the same finish, condition and location keep the higher quantity. Repeating the same import does not double the count. A different location creates a separate entry, so importing a backup made before a move can bring back the old location. Import never removes existing cards. An unavailable printing, unsupported finish or invalid ownership field cancels the entire import.

The UI accepts exports up to 64 MiB and 100,000 entries. The ingress and application must accept the request size. For larger collections use a database backup. Test recovery with a separate account on an isolated instance before relying on the export. Never clear a live collection to test restore.

## Catalog and artwork

The server streams [Scryfall Default Cards](https://scryfall.com/docs/api/bulk-data) as gzipped JSON Lines. It keeps paper printings, generally English plus cards only available in other languages. Search uses local data. Card images load in the browser from Scryfall's CDN, so displaying uncached artwork requires internet access and reveals image requests to the CDN.

An administrator can refresh after 24 hours. The import updates metadata in batches and retains existing inventory and discontinued printings. A failed run can leave partially refreshed metadata. Check the server log and retry. A single application process coordinates imports. Use one replica for this first pass. There is no scheduled synchronization, valuation, camera recognition, other game provider, or persistent offline image cache.

## Kubernetes trial and rollback

- Build the repository Dockerfile from the root with a unique image tag and publish to your own registry when ready. Use a separate test namespace, isolated MariaDB and application storage. Do not point a trial pod at production volumes or database credentials.
- Keep existing application configuration and change the image reference in the deployment or Helm values. Allow server HTTPS access to api.scryfall.com and data.scryfall.io. Allow browser access to cards.scryfall.io. Budget extra MariaDB space for catalog data, indexes, transient logs and backups. A test import used roughly 0.5 GiB for the printing table alone.
- Flyway runs V150.1 and V150.2 on startup. The second migration preserves access for users with existing inventory. Users without cards opt in explicitly. Before upgrading, verify the database has not already advanced beyond that version. Check upstream migrations for conflicts before merging. Avoid changing applied scripts or relying on automatic Flyway repair.
- Verify books still open and no Magic library appears for a new account. Create a Magic library, download the catalog, add a card, restart the pod, confirm the inventory persists and verify a second account sees no Magic library until it creates one. Test an export and backup restoration before using real inventory.
- Before any production upgrade, quiesce writes and retain a consistent MariaDB backup, matching persistent volume snapshots, deployment values, secrets and the previous image digest. For rollback, stop the new workload and restore the matching database and storage snapshots with the previous image. Changes after the snapshot will be lost. Keep separate inventory exports.

## Development checks

Run the backend database test with Docker available from the backend directory.

```sh
./gradlew databaseTest --tests '*CardInventoryTest'
```

Run the focused frontend tests from the frontend directory.

```sh
pnpm exec ng test --watch=false --include='**/cards.component.spec.ts' --include='**/sidebar-sections.spec.ts' --include='**/app.sidebar.component.spec.ts' --include='**/app.routes.spec.ts'
```
