/** The D1 operations used to read and conditionally write provider Setup. */
export interface SetupProviderDatabase {
  prepare(query: string): {
    first<T>(): Promise<T | null>;
    bind(...values: (string | null)[]): {
      first<T>(): Promise<T | null>;
      run(): Promise<{ success: boolean; meta: { changes: number } }>;
    };
  };
}
