<script setup lang="ts">
import { Head, router, useForm } from '@fellowframework/vue'
import { api } from '~/src/fellow.gen'

const props = defineProps<{ redirect: string }>()

const form = useForm(
  api,
  'accounts.session.create',
  { email: '', password: '' },
  { onSuccess: () => router.visit(props.redirect) },
)
</script>

<template>
  <Head title="Sign in" />
  <main class="page narrow">
    <h1>Sign in</h1>
    <form class="card" @submit.prevent="form.submit()">
      <label>
        <span>E-mail</span>
        <input v-model="form.data.email" type="email" autocomplete="username" required />
        <small v-if="form.errors.email" class="error">{{ form.errors.email }}</small>
      </label>
      <label>
        <span>Password</span>
        <input v-model="form.data.password" type="password" autocomplete="current-password" required />
      </label>
      <p v-if="form.errors._" class="error">{{ form.errors._ }}</p>
      <button type="submit" :disabled="form.processing.value">Sign in</button>
    </form>
  </main>
</template>
