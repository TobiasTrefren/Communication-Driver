import * as react from 'react';
import { ReactNode } from 'react';

/**
 * Anything with a `get(route, params)` method: a CommClient, or the
 * `window.comm` bridge exposed by the Electron preload helper.
 */
interface RouteGetter {
    get(route: string, params?: Record<string, unknown>): Promise<any>;
}
interface CommProviderProps {
    client: RouteGetter;
    children?: ReactNode;
}
/** Makes a client available to `useComm()` / `useRoute()` below it. */
declare function CommProvider({ client, children }: CommProviderProps): react.FunctionComponentElement<react.ProviderProps<RouteGetter | null>>;
/** Returns the client given to the nearest `<CommProvider>`. */
declare function useComm<T extends RouteGetter = RouteGetter>(): T;
interface UseRouteOptions {
    /** Set false to hold off fetching (e.g. until the user is signed in). Default true. */
    enabled?: boolean;
    /** Re-fetch on this interval while mounted. */
    refetchIntervalMs?: number;
    /** Use this client instead of the one from context. */
    client?: RouteGetter;
}
interface UseRouteResult<T> {
    data: T | undefined;
    error: Error | null;
    /** True until the first result (or error) for the current route + params arrives. */
    loading: boolean;
    /** Fetch again now. */
    refetch: () => Promise<void>;
}
/** Fetches a route and re-fetches whenever the route name or params change. */
declare function useRoute<T = unknown>(route: string, params?: Record<string, unknown>, options?: UseRouteOptions): UseRouteResult<T>;

export { CommProvider, type CommProviderProps, type RouteGetter, type UseRouteOptions, type UseRouteResult, useComm, useRoute };
