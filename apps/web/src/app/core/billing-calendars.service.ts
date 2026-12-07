import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/**
 * 期制：一組彼此不重疊的期（「國中部學期制」「會考衝刺制」）。期繳方案指一個期制，
 * 報名的期制＝它方案的期制（billing-rules 規則 1「期制」）。**只停用不刪**。
 */
export interface BillingCalendar {
  id: string;
  name: string;
  description: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SaveBillingCalendarInput {
  name?: string;
  description?: string | null;
  isActive?: boolean;
}

@Injectable({ providedIn: 'root' })
export class BillingCalendarsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/billing-calendars`;

  list(): Observable<{ data: BillingCalendar[] }> {
    return this.http.get<{ data: BillingCalendar[] }>(this.endpoint);
  }

  create(input: {
    name: string;
    description?: string | null;
  }): Observable<{ data: BillingCalendar }> {
    return this.http.post<{ data: BillingCalendar }>(this.endpoint, input);
  }

  update(id: string, input: SaveBillingCalendarInput): Observable<{ data: BillingCalendar }> {
    return this.http.put<{ data: BillingCalendar }>(`${this.endpoint}/${id}`, input);
  }
}
