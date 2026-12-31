export const MAX_PAGE_SIZE = 50;

export type ListQuery = {
  cursor?: string | null;
  pageSize?: number;
  unfiltered?: boolean;
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
};
