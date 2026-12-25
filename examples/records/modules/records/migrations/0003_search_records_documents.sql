-- Search of records.document by title and summary, without accents or capital letters.
-- PostgreSQL keeps the column. Adding it rewrites the table, which stays locked meanwhile: on a large one, migrate at a
-- quiet hour.
alter table records_documents
  add column search_text text collate "C" generated always as (fellow_search_text(title, summary)) stored;

create index records_documents_search_idx on records_documents (tenant_id, search_text) include (created_at, id);

-- After the commit, so that the search reads the index without the table from the start.
-- fellow:vacuum records_documents
