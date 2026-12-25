import {signal} from '@angular/core';
import {provideHttpClient} from '@angular/common/http';
import {HttpTestingController, provideHttpClientTesting} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {describe, expect, it} from 'vitest';
import {UserService} from '../settings/user-management/user.service';
import {CardsComponent} from './cards.component';

describe('personal card collection', () => {
  it('previews exact pairs, blocks missing cards and merges repeated copies', async () => {
    TestBed.configureTestingModule({providers: [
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
