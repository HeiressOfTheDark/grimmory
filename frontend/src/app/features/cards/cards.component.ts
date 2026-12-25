import {afterNextRender, Injector, Component, DestroyRef, ElementRef, inject, signal, viewChild} from '@angular/core';
import {HttpClient, HttpErrorResponse} from '@angular/common/http';
import {FormsModule} from '@angular/forms';
import {firstValueFrom} from 'rxjs';
import {API_CONFIG} from '../../core/config/api-config';
import {UserService} from '../settings/user-management/user.service';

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
  imports: [FormsModule],
  templateUrl: './cards.component.html',
  styleUrl: './cards.component.scss',
})
export class CardsComponent {
  private readonly http = inject(HttpClient);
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
  back = false;
  query = '';
  filter = '';
  sort = 'name';
  page = 0;
  resultPage = 0;
  quantity = 1;
  finish = 'nonfoil';
  grade = 'Unknown';
  location = '';

  constructor() {
    this.destroy.onDestroy(() => clearTimeout(this.timer));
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
    }
  }

  private async refresh(page: number) {
    const data = await firstValueFrom(this.http.get<Inventory>(this.url, {params: {q: this.filter, sort: this.sort, page}}));
    this.inventory.set(data);
    this.page = page;
    this.dirty = false;
  }

  restoreInventory(file: File) {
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
      if (!confirm('Restore ' + rows.length + ' entries to your empty personal collection?')) return;
      try {
        await firstValueFrom(this.http.post(this.url + '/restore', rows));
      } catch (e) {
        if (!(e instanceof HttpErrorResponse) || ![400,409].includes(e.status)) throw e;
        this.error.set(e.status === 409 ? 'Only an empty collection can be restored.'
          : 'Nothing restored. Check for duplicates, invalid entries or missing printings.');
        return;
      }
      this.message.set('Restored ' + rows.length + ' entries.');
      this.filter = '';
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
    this.editing = entry;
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
      this.filter = '';
      this.sort = 'recent';
      this.message.set('Imported ' + this.batchCount + (this.batchCount === 1 ? ' card.' : ' cards.'));
      await this.refresh(0);
    });
  }

  reset(adding: boolean) {
    this.importing = false;
    this.preview = [];
    this.batchText = '';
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
        this.dirty = false;
        this.close();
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
      await this.refresh(0);
    });
  }
}
