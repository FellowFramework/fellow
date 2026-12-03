<script setup lang="ts">
import { Head, useAuth } from '@fellowframework/vue'

defineProps<{ app: string }>()
const { auth } = useAuth()
</script>

<template>
  <Head title="" />
  <main class="page">
    <h1>{{ app }}</h1>
    <p>Fellow Framework is running. Pages live in <code>modules/*/pages</code>, contracts in <code>modules/*/routes</code>.</p>
    <p v-if="auth">Signed in as {{ auth.name ?? auth.subject }}.</p>
  </main>
</template>
