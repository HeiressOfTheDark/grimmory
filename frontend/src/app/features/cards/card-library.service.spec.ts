import {signal} from '@angular/core';
import {HttpTestingController} from '@angular/common/http/testing';
import {TestBed} from '@angular/core/testing';
import {describe, expect, it} from 'vitest';
import {createQueryClientHarness, flushQueryAsync} from '../../core/testing/query-testing';
import {UserService} from '../settings/user-management/user.service';
import {CardLibraryService} from './card-library.service';

describe('personal card library', () => {
  it('only creates on request and keeps the decision scoped to the current account', async () => {
    const currentUser = signal({id: 1});
    TestBed.configureTestingModule({providers: [
      ...createQueryClientHarness().providers,
      {provide: UserService, useValue: {currentUser}},
    ]});
    const http = TestBed.inject(HttpTestingController);
    const cards = TestBed.inject(CardLibraryService);
    await flushQueryAsync();
    http.expectOne(r => r.method === 'GET' && r.url.endsWith('/cards/library')).flush(false);
    await flushQueryAsync();
    expect(cards.created()).toBe(false);
    http.expectNone(r => r.method === 'POST');
    const creating = cards.create();
    await flushQueryAsync();
    http.expectOne(r => r.method === 'POST' && r.url.endsWith('/cards/library')).flush(null);
    await creating;
    await flushQueryAsync();
    expect(cards.created()).toBe(true);
    currentUser.set({id: 2});
    await flushQueryAsync();
    http.expectOne(r => r.method === 'GET' && r.url.endsWith('/cards/library')).flush(false);
    await flushQueryAsync();
    expect(cards.created()).toBe(false);
    http.verify();
  });
});
