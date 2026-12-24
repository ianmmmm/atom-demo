declare module '@atom/server' {
  export interface Store<T extends { id: string }> {
    list(): Promise<T[]>
    add(value: Omit<T, 'id'>): Promise<void>
    patch(id: string, value: Partial<Omit<T, 'id'>>): Promise<void>
  }
}
declare module '*.css' {}
