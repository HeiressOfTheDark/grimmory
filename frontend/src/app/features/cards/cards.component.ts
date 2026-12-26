import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {NavigationSkipped, NavigationSkippedCode, Router} from '@angular/router';
import {afterNextRender, computed, effect, Injector, Component, DestroyRef, ElementRef, inject, signal, viewChild} from '@angular/core';
import {HttpClient, HttpErrorResponse} from '@angular/common/http';
import {FormsModule} from '@angular/forms';
import {firstValueFrom} from 'rxjs';
import {API_CONFIG} from '../../core/config/api-config';
import {PageTitleService} from '../../shared/service/page-title.service';
import {UserService} from '../settings/user-management/user.service';

import {AppPageHeaderComponent} from '../../shared/layout/page-header/app.page-header.component';
import {BrowseSearchInputComponent} from '../../shared/browse/search-input/search-input.component';
import {BrowseCardSizeMenuItemsComponent} from '../../shared/browse/card-size-menu-items.component';
import {AppMenuComponent} from '../../shared/ui/menu/app-menu.component';
import {AppMenuItemComponent} from '../../shared/ui/menu/app-menu-item.component';
import {AppMenuTriggerDirective, AppContextMenuDirective} from '../../shared/ui/menu/app-menu-trigger.directive';
import {LucideFunnel, LucideGrid2x2, LucideTable, LucideArrowUp, LucideArrowDown, LucideEllipsis, LucidePlus, LucideChevronDown} from '@lucide/angular';
import {BrowseFilterSectionComponent} from '../../shared/browse/filter-rail/filter-section.component';
import type {BrowseFacetState, BrowseFilterGroup, BrowseFilterToggle} from '../../shared/browse/facets';

const filterKeys = ['set', 'color', 'identity', 'mana', 'cardType', 'subtype', 'type', 'rarity', 'year',
  'artist', 'language', 'finish', 'condition', 'copies', 'assigned', 'location'];
const colorNames: Record<string, string> = {W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green', C: 'Colorless'};

interface SetProgress {
  code: string;
  name: string;
  owned: number;
  total: number;
  copies: number;
}

type Counts = Record<string, Record<string, number>>;

interface Face {
  name: string;
  image_uris?: {normal: string};
  oracle_text?: string;
  flavor_text?: string;
  artist?: string;
  type_line?: string;
  mana_cost?: string;
}

interface Printing extends Face {
  id: string;
  set: string;
  set_name: string;
  collector_number: string;
  lang: string;
  rarity: string;
  released_at?: string;
  finishes: string[];
  card_faces?: Face[];
  scryfall_uri: string;
}

interface ImportRow {
  code: string;
  quantity: number;
  matches: Printing[];
  card?: Printing;
  finish: string;
}

interface Entry {
  id: number;
  version: number;
  card: Printing;
  quantity: number;
  location: string;
  grade: string;
  finish: string;
}

interface Receipt {
  location: string;
  id: number;
  version: number;
  quantity: number;
}

interface Catalog {
  count: number;
  lastSync?: string;
  running: boolean;
  failed: boolean;
}

interface Inventory {
  stacks: number;
  copies: number;
  items: Entry[];
}

@Component({
  selector: 'app-cards',
  imports: [FormsModule, BrowseFilterSectionComponent, AppPageHeaderComponent, BrowseSearchInputComponent,
    BrowseCardSizeMenuItemsComponent, AppMenuComponent, AppMenuItemComponent, AppMenuTriggerDirective,
    AppContextMenuDirective, LucideFunnel, LucideGrid2x2, LucideTable, LucideArrowUp, LucideArrowDown,
    LucideEllipsis, LucidePlus, LucideChevronDown],
  templateUrl: './cards.component.html',
  styleUrl: './cards.component.scss',
})
export class CardsComponent {
  private readonly http = inject(HttpClient);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private collectionScroll = 0;
  private readonly url = API_CONFIG.BASE_URL + '/api/v1/cards';
  private readonly destroy = inject(DestroyRef);
  private readonly searchBox = viewChild<ElementRef<HTMLInputElement>>('searchBox');
  private readonly quantityBox = viewChild<ElementRef<HTMLInputElement>>('quantityBox');
  private readonly injector = inject(Injector);
  private preferredFinish = 'nonfoil';
  private dirty = false;
  readonly lastAdd = signal<{receipt: Receipt; entry: Entry; added: number} | null>(null);
  setCode = '';
  private timer?: ReturnType<typeof setTimeout>;
  readonly user = inject(UserService).currentUser;
  readonly catalog = signal<Catalog | null>(null);
  readonly inventory = signal<Inventory>({stacks: 0, copies: 0, items: []});
  readonly results = signal<Printing[] | null>(null);
  readonly selected = signal<Printing | null>(null);
  readonly busy = signal(false);
  readonly message = signal('');
  readonly error = signal('');
  editing?: Entry;
  adding = false;
  importing = false;
  batchText = '';
  preview: ImportRow[] = [];
  batchCount = 0;
  list = false;
  cardWidth = 180;
  showMetadata = false;
  descending = false;
  readonly owned = signal<Entry[]>([]);
  readonly marked = new Map<number, Entry>();
  bulkFinish = '';
  setsView = false;
  setSearch = '';
  activeSet?: SetProgress;
  readonly sets = signal<SetProgress[]>([]);

  get visibleSets() {
    const term = this.setSearch.trim().toLowerCase();
    return this.sets().filter(set => (set.name + ' ' + set.code).toLowerCase().includes(term));
  }

  completion(set: SetProgress) {
    return Math.floor(100 * set.owned / set.total);
  }

  openSets() {
    clearTimeout(this.searchTimer);
    return this.run(async () => {
      const sets = await firstValueFrom(this.http.get<SetProgress[]>(this.url + '/sets'));
      this.sets.set(sets);
      this.clearSelection();
      this.setsView = true;
      this.host.nativeElement.scrollTop = 0;
    });
  }

  openSet(set: SetProgress) {
    this.activeSet = set;
    this.setsView = false;
    this.picks.set(new Map());
    this.filter = '';
    this.filtersOpen = false;
    this.sort = 'set';
    this.descending = false;
    this.host.nativeElement.scrollTop = 0;
    return this.load();
  }

  get pageSelected() {
    return this.inventory().items.every(item => this.marked.has(item.id));
  }

  get sharedFinishes() {
    return ['nonfoil', 'foil', 'etched'].filter(finish =>
      Array.from(this.marked.values()).every(item => item.card.finishes.includes(finish)));
  }

  bulkGrade = '';
  bulkLocation = '';
  moveCards = false;
  private searchTimer?: ReturnType<typeof setTimeout>;
  private pendingSearch = false;

  searchCollection(text: string, immediate = false) {
    this.filter = text;
    clearTimeout(this.searchTimer);
    const submit = () => {
      if (this.busy()) this.pendingSearch = true;
      else void this.load();
    };
    if (immediate) submit();
    else this.searchTimer = setTimeout(submit, 300);
  }

  setSort(sort: string) {
    this.sort = sort;
    this.descending = sort === 'recent' || sort === 'quantity';
    return this.load();
  }

  menuEntry?: Entry;

  selectPage() {
    const items = this.inventory().items;
    const deselect = this.pageSelected;
    const additions = items.filter(item => !this.marked.has(item.id));
    if (!deselect && this.marked.size + additions.length > 500) {
      this.error.set('Select up to 500 entries per edit.');
      return;
    }
    for (const item of items) {
      if (deselect) this.marked.delete(item.id);
      else this.marked.set(item.id, item);
    }
    this.selectionChanged();
  }

  toggleMark(item: Entry) {
    if (this.marked.has(item.id)) this.marked.delete(item.id);
    else if (this.marked.size < 500) this.marked.set(item.id, item);
    else this.error.set('Select up to 500 entries per edit.');
    this.selectionChanged();
  }

  private selectionChanged() {
    if (!this.marked.size) this.clearSelection();
    if (!this.sharedFinishes.includes(this.bulkFinish)) this.bulkFinish = '';
  }

  clearSelection() {
    this.marked.clear();
    this.bulkFinish = '';
    this.bulkGrade = '';
    this.bulkLocation = '';
    this.moveCards = false;
  }

  private selectedTargets() {
    return Array.from(this.marked.values(), ({id, version}) => ({id, version}));
  }

  deleteSelection() {
    const targets = this.selectedTargets();
    if (this.busy() || !targets.length) return;
    const copies = Array.from(this.marked.values()).reduce((sum, item) => sum + item.quantity, 0);
    const summary = copies + (copies === 1 ? ' card' : ' cards') + ' across ' + targets.length
      + (targets.length === 1 ? ' selected entry' : ' selected entries');
    if (!confirm('Delete ' + summary + ' from your collection? This cannot be undone.')) return;
    return this.run(async () => {
      try {
        await firstValueFrom(this.http.post(this.url + '/bulk/delete', {targets}));
      } catch (e) {
        if (!(e instanceof HttpErrorResponse) || e.status !== 409) throw e;
        this.error.set('Nothing deleted. The selection changed. Review the refreshed collection and select again.');
        this.dirty = true;
        await this.refresh(this.page);
        return;
      }
      this.clearSelection();
      this.dirty = true;
      this.message.set('Deleted ' + summary + '.');
      await this.refresh(this.page);
    });
  }

  updateSelection() {
    const targets = this.selectedTargets();
    if (!targets.length || (!this.bulkGrade && !this.bulkFinish && !this.moveCards)) return;
    return this.run(async () => {
      await firstValueFrom(this.http.put(this.url + '/bulk', {
        targets, finish: this.bulkFinish || null, grade: this.bulkGrade || null, location: this.moveCards ? this.bulkLocation : null,
      }));
      this.dirty = true;
      this.message.set('Updated ' + targets.length + ' entries.');
      await this.refresh(0);
    });
  }

  browseMetadata(key: string, value: string) {
    this.activeSet = undefined;
    this.collectionScroll = 0;
    this.close();
    this.filter = '';
    this.picks.set(new Map([[key, new Map([[value, 'included' as const]])]]));
    this.filtersOpen = true;
    this.dirty = true;
    return this.load();
  }

  private async loadOwned(entry: Entry) {
    try {
      const rows = await firstValueFrom(this.http.get<Entry[]>(this.url + '/owned/' + entry.card.id));
      if (this.editing === entry) this.owned.set(rows.filter(row => row.id !== entry.id));
    } catch {
      if (this.editing === entry) this.error.set('Could not load other owned printings.');
    }
  }

  back = false;
  query = '';
  filter = '';
  filtersOpen = false;
  private readonly counts = signal<Counts>({});
  private readonly picks = signal(new Map<string, Map<string, BrowseFacetState>>());
  readonly filterCount = computed(() => Array.from(this.picks().values()).reduce((n, values) => n + values.size, 0));
  readonly groups = computed<BrowseFilterGroup[]>(() => filterKeys.map(key => ({
    key, labelKey: 'cardFilters.' + key, multiValued: false, picks: this.picks(),
    values: Object.entries(this.counts()[key] ?? {}).map(([value, count]) => ({
      facetKey: key, value, count, label: key === 'color' || key === 'identity' ? colorNames[value] ?? value : key === 'language' ? value.toUpperCase() : value || 'Unassigned',
    })),
  })));
  sort = 'name';
  page = 0;
  resultPage = 0;
  quantity = 1;
  finish = 'nonfoil';
  grade = 'Unknown';
  location = '';

  readonly libraryTitle = 'Magic: The Gathering';

  constructor() {
    inject(Router).events.pipe(takeUntilDestroyed()).subscribe(event => {
      if (event instanceof NavigationSkipped && event.code === NavigationSkippedCode.IgnoredSameUrlNavigation
          && event.url === '/cards/mtg' && !this.busy()) {
        this.setsView = false;
        if (this.activeSet) {
          this.activeSet = undefined;
          this.dirty = true;
        }
        this.close();
      }
    });
    const pageTitle = inject(PageTitleService);
    effect(() => {
      const card = this.selected();
      pageTitle.setPageTitle(card ? this.libraryTitle + '/' + card.name : this.libraryTitle);
    });
    this.destroy.onDestroy(() => { clearTimeout(this.timer); clearTimeout(this.searchTimer); });
    void this.status();
    void this.load();
  }

  async status(start = false) {
    clearTimeout(this.timer);
    try {
      if (start) await firstValueFrom(this.http.post(this.url + '/catalog', {}));
      const state = await firstValueFrom(this.http.get<Catalog>(this.url + '/catalog'));
      this.catalog.set(state);
      if (state.running && !this.destroy.destroyed) this.timer = setTimeout(() => void this.status(), 3000);
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse && e.status === 409
        ? 'This catalog was updated within the last 24 hours.' : 'Could not check catalog. Try again.');
    }
  }

  private async run(action: () => Promise<void>) {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set('');
    this.message.set('');
    try {
      await action();
    } catch (e) {
      this.error.set(e instanceof HttpErrorResponse && e.status === 409
        ? 'Entry changed or matches an existing stack. Reload the collection before editing.'
        : 'Request failed. Check your collection before retrying.');
    } finally {
      this.busy.set(false);
      if (this.pendingSearch && !this.destroy.destroyed) {
        this.pendingSearch = false;
        void this.load();
      }
    }
  }

  private async fetchCounts() {
    this.counts.set(await firstValueFrom(this.http.get<Counts>(this.url + '/facets')));
  }

  toggleFilters() {
    this.filtersOpen = !this.filtersOpen;
    if (this.filtersOpen) void this.run(() => this.fetchCounts());
  }

  changeFilter({key, value, state}: BrowseFilterToggle) {
    if (this.busy()) return;
    const picks = new Map(this.picks());
    const values = new Map(picks.get(key));
    if (state) values.set(value, state);
    else values.delete(value);
    picks.set(key, values);
    this.picks.set(picks);
    return this.load();
  }

  clearFilters() {
    this.activeSet = undefined;
    this.picks.set(new Map());
    this.filter = '';
    return this.load();
  }

  private async refresh(page: number, keepSelection = false): Promise<void> {
    const params: Record<string, string | number | string[]> = {q: this.filter, sort: this.sort, direction: this.descending ? 'desc' : 'asc', page};
    if (this.activeSet) params['setCode'] = this.activeSet.code;
    for (const [key, values] of this.picks()) {
      for (const state of ['included', 'excluded']) {
        const selected = Array.from(values).filter(([, pick]) => pick === state).map(([value]) => value);
        if (selected.length) params[(state === 'included' ? 'include.' : 'exclude.') + key] = selected;
      }
    }
    const data = await firstValueFrom(this.http.get<Inventory>(this.url, {params}));
    if (!data.items.length && page > 0) {
      await this.refresh(0);
      return;
    }
    if (!keepSelection) this.clearSelection();
    this.menuEntry = undefined;
    this.inventory.set(data);
    this.page = page;
    if (this.filtersOpen && this.dirty) await this.fetchCounts();
    this.dirty = false;
  }

  importJson(file: File) {
    return this.run(async () => {
      if (file.size > 64 * 1024 * 1024) {
        this.error.set('Choose a Grimmory JSON export under 64 MiB.');
        return;
      }
      let rows: unknown;
      try {
        rows = JSON.parse(await file.text());
      } catch {
        this.error.set('This file is not valid JSON.');
        return;
      }
      if (!Array.isArray(rows) || !rows.length || rows.length > 100000) {
        this.error.set('Choose a Grimmory export containing 1–100,000 entries.');
        return;
      }
      if (!confirm('Import ' + rows.length + ' entries into your collection?\n\n'
        + 'Matching printings with the same finish, condition and location keep the higher quantity. '
        + 'Other entries are added. Nothing is removed.')) return;
      try {
        await firstValueFrom(this.http.post(this.url + '/import/json', rows));
      } catch (e) {
        if (!(e instanceof HttpErrorResponse) || e.status !== 400) throw e;
        this.error.set('Nothing imported. Check for invalid entries, unsupported finishes or missing printings.');
        return;
      }
      this.message.set('Import complete. Processed ' + rows.length + (rows.length === 1 ? ' entry.' : ' entries.'));
      this.activeSet = undefined;
      this.picks.set(new Map());
      this.filter = '';
      this.dirty = true;
      await this.refresh(0);
    });
  }

  exportInventory() {
    return this.run(async () => {
      const data = await firstValueFrom(this.http.get(this.url + '/export', {responseType: 'blob'}));
      const link = document.createElement('a');
      link.href = URL.createObjectURL(data);
      link.download = 'grimmory-mtg-' + new Date().toISOString().slice(0, 10) + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    });
  }

  goToPage(page: number) {
    return this.run(async () => {
      await this.refresh(page, true);
      this.host.nativeElement.scrollTop = 0;
    });
  }

  load(page = 0) {
    return this.run(() => this.refresh(page));
  }

  search(page = 0) {
    if (!this.query.trim()) return;
    return this.run(async () => {
      const q = [this.setCode.trim(), this.query.trim()].filter(Boolean).join(' ');
      const cards = await firstValueFrom(this.http.get<Printing[]>(this.url + '/search', {params: {q, page}}));
      this.results.set(cards);
      this.resultPage = page;
      if (page === 0 && cards.length === 1) this.choose(cards[0]);
    });
  }

  image(card: Printing, back = false) {
    return card.image_uris?.normal ?? card.card_faces?.[back ? 1 : 0]?.image_uris?.normal;
  }

  choose(card: Printing, entry?: Entry) {
    clearTimeout(this.searchTimer);
    if (entry && !this.editing) this.collectionScroll = this.host.nativeElement.scrollTop;
    this.host.nativeElement.scrollTop = 0;
    this.editing = entry;
    this.owned.set([]);
    if (entry) void this.loadOwned(entry);
    this.back = false;
    this.quantity = entry?.quantity ?? 1;
    this.grade = entry?.grade ?? this.grade;
    this.location = entry?.location ?? this.location;
    this.finish = entry?.finish ?? (card.finishes.includes(this.preferredFinish) ? this.preferredFinish : card.finishes[0]);
    if (!entry) afterNextRender(() => {
      const input = this.quantityBox()?.nativeElement;
      input?.focus();
      input?.select();
    }, {injector: this.injector});
    this.selected.set(card);
  }

  previewBatch() {
    return this.run(async () => {
      this.preview = [];
      const tokens = this.batchText.split(/[\s,;]+/).filter(Boolean);
      if (!tokens.length || tokens.length % 2 || tokens.length > 1000) {
        this.error.set('Enter 1-500 set and number pairs, for example SOS 51 SOS 52.');
        return;
      }
      const counts = new Map<string, number>();
      for (let i = 0; i < tokens.length; i += 2) {
        const code = tokens[i].toLowerCase() + ' ' + tokens[i + 1].toLowerCase();
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      const numbers = Array.from(counts.keys(), code => {
        const [set, number] = code.split(' ');
        return {set, number};
      });
      const cards = await firstValueFrom(this.http.post<Printing[]>(this.url + '/import/preview', {numbers}));
      this.batchCount = tokens.length / 2;
      this.preview = Array.from(counts, ([code, quantity]) => {
        const matches = cards.filter(c => (c.set + ' ' + c.collector_number).toLowerCase() === code);
        const row: ImportRow = {code, quantity, matches, finish: ''};
        if (matches.length === 1) this.pickPrinting(row, matches[0]);
        return row;
      });
    });
  }

  pickPrinting(row: ImportRow, card?: Printing) {
    row.card = card;
    row.finish = card?.finishes.includes('nonfoil') ? 'nonfoil' : card?.finishes[0] ?? '';
  }

  get readyToImport() {
    return this.preview.length > 0 && this.preview.every(row => row.card && row.finish);
  }

  importBatch() {
    if (!this.readyToImport) return;
    return this.run(async () => {
      const entries = this.preview.map(row => ({
        printing: row.card!.id, quantity: row.quantity, finish: row.finish, grade: this.grade, location: this.location,
      }));
      await firstValueFrom(this.http.post(this.url + '/import', {entries}));
      this.close();
      this.activeSet = undefined;
      this.picks.set(new Map());
      this.filter = '';
      this.dirty = true;
      this.sort = 'recent';
      this.descending = true;
      this.message.set('Imported ' + this.batchCount + (this.batchCount === 1 ? ' card.' : ' cards.'));
      await this.refresh(0);
    });
  }

  reset(adding: boolean) {
    this.importing = false;
    this.preview = [];
    this.batchText = '';
    clearTimeout(this.searchTimer);
    this.adding = adding;
    this.editing = undefined;
    this.selected.set(null);
    this.query = '';
    this.results.set(null);
    this.error.set('');
    this.message.set('');
    if (adding) this.resetFocus();
  }

  close() {
    if (this.editing) {
      afterNextRender(() => { this.host.nativeElement.scrollTop = this.collectionScroll; }, {injector: this.injector});
    }
    this.reset(false);
    this.lastAdd.set(null);
    this.setCode = '';
    this.grade = 'Unknown';
    this.location = '';
    this.preferredFinish = 'nonfoil';
    if (this.dirty) void this.load();
  }

  undo() {
    const last = this.lastAdd();
    if (!last) return;
    return this.run(async () => {
      const {receipt, entry, added} = last;
      const url = this.url + '/' + receipt.id;
      const params = {version: receipt.version};
      const remaining = receipt.quantity - added;
      await firstValueFrom(remaining === 0
        ? this.http.delete(url, {params})
        : this.http.put(url, {printing: entry.card.id, finish: entry.finish, grade: entry.grade,
            location: entry.location, quantity: remaining}, {params}));
      this.lastAdd.set(null);
      this.message.set('Undid ' + added + ' × ' + entry.card.name);
      this.resetFocus();
    });
  }

  private resetFocus() {
    afterNextRender(() => this.searchBox()?.nativeElement.focus(), {injector: this.injector});
  }

  save(card: Printing, again: boolean) {
    const entry = this.editing;
    const body = {printing: card.id, quantity: this.quantity, location: this.location, finish: this.finish, grade: this.grade};
    return this.run(async () => {
      if (entry) {
        await firstValueFrom(this.http.put(this.url + '/' + entry.id, body, {params: {version: entry.version}}));
      } else {
        const receipt = await firstValueFrom(this.http.post<Receipt>(this.url, body));
        if (again) {
          this.lastAdd.set({receipt, entry: {...body, ...receipt, card}, added: body.quantity});
          if (card.finishes.length > 1) this.preferredFinish = body.finish;
        }
      }
      if (again) {
        this.dirty = true;
        this.reset(true);
      } else {
        this.close();
        this.dirty = true;
      }
      this.message.set((entry ? 'Updated ' : 'Added ') + body.quantity + ' × ' + card.name + ' · ' + card.set_name + ' · ' + card.set.toUpperCase() + ' #' + card.collector_number);
      if (!again) await this.refresh(entry ? this.page : 0);
    });
  }

  remove(entry: Entry) {
    if (!confirm('Remove all ' + entry.quantity + ' copies in this entry?')) return;
    return this.run(async () => {
      await firstValueFrom(this.http.delete(this.url + '/' + entry.id, {params: {version: entry.version}}));
      this.close();
      this.dirty = true;
      await this.refresh(0);
    });
  }
}
