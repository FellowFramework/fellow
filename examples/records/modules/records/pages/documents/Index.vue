<script setup lang="ts">
import { Head, useAuth, useForm, usePagination } from '@fellowframework/vue'
import { documentInputSchema } from '~/modules/records/entities/document'
import { api } from '~/src/fellow.gen'

defineProps<{ title: string }>()

const { can } = useAuth()
const list = usePagination(api, 'records.documents.list', { limit: 20 })
const form = useForm(
  api,
  'records.documents.create',
  { title: '', summary: null, status: '' },
  {
    schema: documentInputSchema,
    onSuccess: () => {
      form.reset()
      list.refresh()
    },
  },
)
</script>

<template>
  <Head :title="title" />
  <main class="page">
    <h1>{{ title }}</h1>

    <form v-if="can('records.document.create')" class="card" @submit.prevent="form.submit()">
      <label>
        <span>Title</span>
        <input v-model="form.data.title" type="text" />
        <small v-if="form.errors.title" class="error">{{ form.errors.title }}</small>
      </label>
      <label>
        <span>Summary</span>
        <textarea v-model="form.data.summary" rows="3" />
        <small v-if="form.errors.summary" class="error">{{ form.errors.summary }}</small>
      </label>
      <label>
        <span>Status</span>
        <input v-model="form.data.status" type="text" />
        <small v-if="form.errors.status" class="error">{{ form.errors.status }}</small>
      </label>
      <p v-if="form.errors._" class="error">{{ form.errors._ }}</p>
      <button type="submit" :disabled="form.processing.value">Create</button>
    </form>

    <p v-if="list.loading.value">Loading…</p>
    <p v-else-if="list.error.value" class="error">{{ list.error.value.message }}</p>
    <p v-else-if="list.items.value.length === 0">No documents yet.</p>
    <ul v-else class="list">
      <li v-for="item in list.items.value" :key="item.id">{{ item.title }}</li>
    </ul>

    <nav class="pager">
      <button :disabled="!list.hasPrevious.value" @click="list.previous()">Previous</button>
      <span>Page {{ list.page.value }}</span>
      <button :disabled="!list.hasNext.value" @click="list.next()">Next</button>
    </nav>
  </main>
</template>
