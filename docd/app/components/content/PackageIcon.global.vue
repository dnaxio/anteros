<template>
  <Icon
    v-if="name === 'mdb'"
    name="simple-icons:mongodb"
    class="size-6 text-muted-foreground"
  />
  <Icon
    v-else-if="name === 'duckdb'"
    name="simple-icons:duckdb"
    class="size-6 text-muted-foreground"
  />
  <Typescript
    v-else
    :size="24"
    class="text-muted-foreground"
  />
</template>

<script lang="ts" setup>
  import { Typescript } from "@dev.icons/vue/mono";

  defineProps<{
    /** First-party package whose icon to render. */
    name: "duckdb" | "sdk" | "mdb";
  }>();
</script>
