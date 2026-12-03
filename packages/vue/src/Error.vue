<script setup lang="ts">
defineProps<{ status: number; code: string; message: string }>()
</script>

<template>
  <main style="max-width: 32rem; margin: 15vh auto; padding: 0 1.5rem; font-family: system-ui, sans-serif">
    <p style="color: #6b7280; margin: 0">{{ status }} · {{ code }}</p>
    <h1 style="margin: 0.25rem 0 1rem">{{ message }}</h1>
    <a href="/">Back to start</a>
  </main>
</template>
