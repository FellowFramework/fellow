<script setup lang="ts">
import '@fellowframework/ask/element'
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
    <!-- Answers from /__fellow/knowledge.txt (docs/ and the contracts), on the user's device. -->
    <fellow-ask v-if="auth" subject="the records application" suggestions="Who can approve a document?|How do I send a document for review?" />
  </main>
</template>
