import {provideRouter} from '@angular/router';
import {RouterTestingHarness} from '@angular/router/testing';
import {Title} from '@angular/platform-browser';
import {signal} from '@angular/core';
import {provideHttpClient} from '@angular/common/http';
import {HttpTestingController, provideHttpClientTesting} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {describe, expect, it, vi} from 'vitest';
import {UserService} from '../settings/user-management/user.service';
import {getTranslocoModule} from '../../core/testing/transloco-testing';
import {CardsComponent} from './cards.component';

describe('personal card collection', () => {
  it('returns from a card to the collection when the sidebar navigates to MTG again', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideRouter([{path: 'cards/mtg', component: CardsComponent}]),
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const harness = await RouterTestingHarness.create();
    const component = await harness.navigateByUrl('/cards/mtg', CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush({items: [], stacks: 0, copies: 0});
    await harness.fixture.whenStable();
    component.choose({
      id: 'test', name: 'Example', set: 'tst', set_name: 'Test', collector_number: '1',
      lang: 'en', rarity: 'common', finishes: ['nonfoil'], scryfall_uri: '',
    });
    harness.detectChanges();
    expect(harness.routeNativeElement?.querySelector('.card-editor')).toBeTruthy();

    await harness.navigateByUrl('/cards/mtg');
    expect(component.selected()).toBeNull();
    expect(harness.routeNativeElement?.querySelector('.card-editor')).toBeNull();
    http.verify();
  });

  it('imports an export into a populated collection after confirmation', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const page = {items: [], stacks: 1, copies: 2};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush(page);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector<HTMLButtonElement>('.tools .more')!.click();
    await fixture.whenStable();
    const picker = root.querySelector<HTMLInputElement>('input[type=file]')!;
    const click = vi.spyOn(picker, 'click').mockImplementation(() => {});
    Array.from(document.querySelectorAll<HTMLElement>('app-menu-item'))
      .find(node => node.textContent?.trim() === 'Import JSON')!.click();
    expect(click).toHaveBeenCalledOnce();
    const rows = [{scryfallId: '11111111-2222-3333-4444-555555555555', quantity: 2, finish: 'foil', grade: 'NM', location: 'Box'}];
    const file = new File([JSON.stringify(rows)], 'export.json');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    try {
      await fixture.componentInstance.importJson(file);
      http.verify();
      const saving = fixture.componentInstance.importJson(file);
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
      const post = http.expectOne(r => r.url.endsWith('/import/json'));
      expect(post.request.body).toEqual(rows);
      post.flush(null);
      await Promise.resolve();
      http.expectOne(r => r.url.endsWith('/cards')).flush(page);
      await saving;
      expect(fixture.componentInstance.message()).toContain('Import complete');
      http.verify();
    } finally {
      confirm.mockRestore();
      click.mockRestore();
    }
  });

  it('confirms the total copies before deleting selected entries across pages', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const component = fixture.componentInstance;
    const card = {name: 'Example', set: 'sos', finishes: ['foil']};
    const entry = {id: 1, version: 2, quantity: 3, finish: 'foil', card};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 100});
    http.expectOne(r => r.url.endsWith('/cards')).flush({items: [entry], stacks: 41, copies: 43});
    await fixture.whenStable();
    component.selectPage();
    const next = component.goToPage(1);
    http.expectOne(r => r.params.get('page') === '1').flush({
      items: [{...entry, id: 41, version: 0, quantity: 1}], stacks: 41, copies: 43,
    });
    await next;
    component.selectPage();
    fixture.detectChanges();
    const button: HTMLButtonElement = fixture.nativeElement.querySelector('.delete-selection');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    try {
      button.click();
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining('4 cards across 2 selected entries'));
      http.verify();
      expect(component.marked.size).toBe(2);
      button.click();
      const request = http.expectOne(r => r.method === 'POST' && r.url.endsWith('/bulk/delete'));
      expect(request.request.body.targets).toEqual([{id: 1, version: 2}, {id: 41, version: 0}]);
      request.flush(null);
      await Promise.resolve();
      http.expectOne(r => r.params.get('page') === '1').flush({items: [], stacks: 39, copies: 39});
      await Promise.resolve();
      http.expectOne(r => r.params.get('page') === '0').flush({items: [], stacks: 39, copies: 39});
      await fixture.whenStable();
      expect(component.marked.size).toBe(0);
      expect(component.page).toBe(0);
      http.verify();
    } finally {
      confirm.mockRestore();
    }
  });

  it('opens a set by code and keeps versioned selections across pages', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const root: HTMLElement = fixture.nativeElement;
    const component = fixture.componentInstance;
    const card = {id: 'a', name: 'Example', set: 'sos', set_name: 'Secrets of Strixhaven', collector_number: '51',
      lang: 'en', rarity: 'rare', finishes: ['foil','nonfoil']};
    const entry = {id: 1, version: 2, quantity: 1, finish: 'foil', grade: 'NM', location: 'Box', card};
    const page = {items: [entry], stacks: 41, copies: 41};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 100});
    http.expectOne(r => r.url.endsWith('/cards')).flush(page);
    await fixture.whenStable();
    root.querySelector<HTMLButtonElement>('[aria-label="Collection view"] button:last-child')!.click();
    http.expectOne(r => r.url.endsWith('/sets')).flush([{name: card.set_name, code: 'sos', owned: 40, total: 100, copies: 41}]);
    await fixture.whenStable();
    expect(root.querySelector('.set-count')?.textContent).toContain('40%');
    root.querySelector<HTMLButtonElement>('.set-tile')!.click();
    http.expectOne(r => r.params.get('setCode') === 'sos').flush(page);
    await fixture.whenStable();
    component.selectPage();
    const next = component.goToPage(1);
    http.expectOne(r => r.params.get('page') === '1').flush({...page, items: [{...entry, id: 2, card: {...card, finishes: ['foil']}}]});
    await next;
    component.selectPage();
    expect(component.sharedFinishes).toEqual(['foil']);
    component.bulkFinish = 'foil';
    const update = component.updateSelection();
    const put = http.expectOne(r => r.url.endsWith('/bulk'));
    expect(put.request.body.targets).toEqual([{id: 1, version: 2}, {id: 2, version: 2}]);
    expect(put.request.body.finish).toBe('foil');
    put.flush(null);
    await Promise.resolve();
    http.expectOne(r => r.params.get('setCode') === 'sos').flush(page);
    await update;
    expect(component.marked.size).toBe(0);
    http.verify();
  });

  it('hides the Add menu when switching to either entry screen', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush({items: [], stacks: 0, copies: 0});
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    for (const label of ['Bulk import', 'Add physical card']) {
      root.querySelector<HTMLButtonElement>('.tools .primary')!.click();
      await fixture.whenStable();
      const item = Array.from(document.querySelectorAll<HTMLElement>('app-menu-item'))
        .find(node => node.textContent?.trim() === label)!;
      const menu = item.closest('app-menu')!;
      expect(menu.classList.contains('hidden')).toBe(false);
      item.click();
      await fixture.whenStable();
      expect(root.querySelector(label === 'Bulk import' ? 'textarea' : 'input[name=query]')).toBeTruthy();
      expect(menu.isConnected && !menu.classList.contains('hidden')).toBe(false);
      root.querySelector<HTMLButtonElement>('header button')!.click();
      await fixture.whenStable();
    }
    http.verify();
  });

  it('switches views, edits selected rows and follows a detail chip back to the collection', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const root: HTMLElement = fixture.nativeElement;
    const component = fixture.componentInstance;
    const card = {id: 'a', name: 'Example', set: 'sos', set_name: 'Secrets of Strixhaven', collector_number: '51',
      lang: 'en', rarity: 'rare', artist: 'Artist', type_line: 'Creature', finishes: ['foil'], released_at: '2026-04-24'};
    const entry = {id: 1, version: 2, quantity: 3, finish: 'foil', grade: 'NM', location: 'Box', card};
    const page = {items: [entry], stacks: 1, copies: 3};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush(page);
    await fixture.whenStable();
    const title = TestBed.inject(Title);
    expect(title.getTitle()).toBe('Magic: The Gathering - Grimmory');
    expect(root.querySelector('.finish')?.textContent).toContain('foil');
    root.querySelector<HTMLButtonElement>('[aria-label="Collection view"] button:nth-child(2)')!.click();
    await fixture.whenStable();
    root.querySelector<HTMLInputElement>('tbody input')!.click();
    component.bulkGrade = 'LP';
    const update = component.updateSelection();
    const put = http.expectOne(r => r.url.endsWith('/bulk'));
    expect(put.request.body).toEqual({targets: [{id: 1, version: 2}], grade: 'LP', location: null, finish: null});
    put.flush(null);
    await Promise.resolve();
    http.expectOne(r => r.url.endsWith('/cards')).flush(page);
    await update;
    await fixture.whenStable();
    root.querySelector<HTMLButtonElement>('.row-title')!.click();
    http.expectOne(r => r.url.endsWith('/owned/a')).flush([entry, {...entry, id: 2, location: 'Binder'}]);
    await fixture.whenStable();
    expect(title.getTitle()).toBe('Magic: The Gathering/Example - Grimmory');
    expect(root.querySelector('.owned')?.textContent).toContain('Binder');
    expect(root.textContent).toContain('2026-04-24');
    root.querySelector<HTMLButtonElement>('.chips button')!.click();
    http.expectOne(r => r.params.get('include.set') === card.set_name).flush(page);
    await Promise.resolve();
    http.expectOne(r => r.url.endsWith('/facets')).flush({set: {[card.set_name]: 3}});
    await fixture.whenStable();
    expect(title.getTitle()).toBe('Magic: The Gathering - Grimmory');
    expect(root.querySelector('table')).toBeTruthy();
    http.verify();
  });

  it('opens the book filter panel and applies a set across the collection', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const empty = {items: [], stacks: 0, copies: 0};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush(empty);
    await fixture.whenStable();
    const root: HTMLElement = fixture.nativeElement;
    root.querySelector<HTMLButtonElement>('.filter-toggle')!.click();
    http.expectOne(r => r.url.endsWith('/facets')).flush({set: {'Secrets of Strixhaven': 2}});
    await fixture.whenStable();
    expect(root.querySelector('aside')?.textContent).toContain('Secrets of Strixhaven');
    root.querySelector<HTMLElement>('[title="Secrets of Strixhaven"]')!.click();
    http.expectOne(r => r.params.get('include.set') === 'Secrets of Strixhaven').flush(empty);
    await fixture.whenStable();
    expect(root.textContent).toContain('No matching entries');
    expect(root.textContent).not.toContain('Restore JSON');
    fixture.componentInstance.clearFilters();
    http.expectOne(r => r.url.endsWith('/cards') && !r.params.has('include.set')).flush(empty);
    await fixture.whenStable();
    http.verify();
  });

  it('previews exact pairs, blocks missing cards and merges repeated copies', async () => {
    TestBed.configureTestingModule({imports: [getTranslocoModule()], providers: [
      provideHttpClient(), provideHttpClientTesting(),
      {provide: UserService, useValue: {currentUser: signal(null)}},
    ]});
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const component = fixture.componentInstance;
    const empty = {items: [], stacks: 0, copies: 0};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20});
    http.expectOne(r => r.url.endsWith('/cards')).flush(empty);
    await fixture.whenStable();
    component.importing = true;
    component.batchText = 'sos 51 SOS 52,\nsos 51';
    const card = {id: 'a', set: 'sos', set_name: 'Secrets of Strixhaven', name: 'Example',
      collector_number: '51', finishes: ['foil', 'nonfoil']};
    const first = component.previewBatch();
    const preview = http.expectOne(r => r.url.endsWith('/import/preview'));
    expect(preview.request.body.numbers).toEqual([{set: 'sos', number: '51'}, {set: 'sos', number: '52'}]);
    preview.flush([card]);
    await first;
    expect(component.readyToImport).toBe(false);
    component.importBatch();
    http.verify();
    const next = component.previewBatch();
    http.expectOne(r => r.url.endsWith('/import/preview')).flush([card,
      {...card, id: 'b', collector_number: '52', finishes: ['foil']}]);
    await next;
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Secrets of Strixhaven');
    const saving = component.importBatch();
    const request = http.expectOne(r => r.url.endsWith('/import'));
    expect(request.request.body.entries).toEqual([
      {printing: 'a', quantity: 2, finish: 'nonfoil', location: '', grade: 'Unknown'},
      {printing: 'b', quantity: 1, finish: 'foil', location: '', grade: 'Unknown'},
    ]);
    request.flush(null);
    await Promise.resolve();
    http.expectOne(r => r.url.endsWith('/cards')).flush(empty);
    await saving;
    expect(component.message()).toBe('Imported 3 cards.');
    http.verify();
  });

  it('selects a unique printing and keeps the box for the next card', async () => {
    TestBed.configureTestingModule({
      imports: [getTranslocoModule()],
      providers: [
        provideHttpClient(), provideHttpClientTesting(),
        {provide: UserService, useValue: {currentUser: signal({permissions: {admin: false}})}},
      ],
    });
    const fixture = TestBed.createComponent(CardsComponent);
    const http = TestBed.inject(HttpTestingController);
    const component = fixture.componentInstance;
    const empty = {items: [], stacks: 0, copies: 0};
    http.expectOne(r => r.url.endsWith('/catalog')).flush({count: 20, running: false});
    http.expectOne(r => r.url.endsWith('/cards')).flush(empty);
    await fixture.whenStable();
    expect(fixture.nativeElement.textContent).not.toContain('Update Scryfall');
    component.reset(true);
    component.setCode = 'tst';
    component.query = '001a';
    const searching = component.search();
    http.expectOne(r => r.params.get('q') === 'tst 001a').flush([{
      id: 'test', name: 'Example', finishes: ['foil'], collector_number: '001a', set: 'tst',
      card_faces: [{image_uris: {normal: 'front'}}, {image_uris: {normal: 'back'}}],
    }]);
    await searching;
    const card = component.selected()!;
    expect(component.image(card, true)).toBe('back');
    component.quantity = 4;
    component.location = 'Box 07';
    const saving = component.save(card, true);
    const post = http.expectOne(r => r.method === 'POST');
    expect(post.request.body).toEqual({quantity: 4, finish: 'foil', location: 'Box 07', grade: 'Unknown', printing: 'test'});
    post.flush({id: 11, version: 3, quantity: 6, location: 'Box 07'});
    await saving;
    expect(component.selected()).toBeNull();
    expect(component.location).toBe('Box 07');
    expect(component.adding).toBe(true);
    expect(component.setCode).toBe('tst');
    const undo = component.undo();
    const put = http.expectOne(r => r.method === 'PUT');
    expect(put.request.params.get('version')).toBe('3');
    expect(put.request.body.quantity).toBe(2);
    put.flush(null);
    await undo;
    expect(component.lastAdd()).toBeNull();
    component.choose({...card, finishes: ['nonfoil', 'foil']});
    expect(component.finish).toBe('nonfoil');
    const newStack = component.save(card, true);
    http.expectOne(r => r.method === 'POST').flush({id: 12, version: 0, quantity: 1, location: 'Box 07'});
    await newStack;
    const undoNew = component.undo();
    const deletion = http.expectOne(r => r.method === 'DELETE' && r.url.endsWith('/12'));
    expect(deletion.request.params.get('version')).toBe('0');
    deletion.flush(null);
    await undoNew;
    component.close();
    http.expectOne(r => r.url.endsWith('/cards')).flush(empty);
    await fixture.whenStable();
    expect(component.setCode).toBe('');
    http.verify();
  });
});
