import {computed, inject, Service} from '@angular/core';
import {HttpClient} from '@angular/common/http';
import {CanActivateFn, Router} from '@angular/router';
import {injectQuery, QueryClient} from '@tanstack/angular-query';
import {firstValueFrom, map} from 'rxjs';
import {API_CONFIG} from '../../core/config/api-config';
import {UserService} from '../settings/user-management/user.service';

const url = API_CONFIG.BASE_URL + '/api/v1/cards/library';
const key = (userId?: number) => ['card-library', userId] as const;

export const cardLibraryGuard: CanActivateFn = () => {
  const router = inject(Router);
  return inject(HttpClient).get<boolean>(url).pipe(
    map(created => created || router.createUrlTree(['/dashboard'])),
  );
};

@Service()
export class CardLibraryService {
  private readonly http = inject(HttpClient);
  private readonly user = inject(UserService).currentUser;
  private readonly client = inject(QueryClient);
  private readonly membership = injectQuery(() => ({
    queryKey: key(this.user()?.id),
    enabled: !!this.user()?.id,
    queryFn: () => firstValueFrom(this.http.get<boolean>(url)),
  }));
  readonly created = computed(() => this.membership.data());

  async create() {
    const id = this.user()?.id;
    if (!id) throw new Error('Sign in required');
    await this.client.cancelQueries({queryKey: key(id)});
    await firstValueFrom(this.http.post<void>(url, {}));
    this.client.setQueryData(key(id), true);
  }
}
