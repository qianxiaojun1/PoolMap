<script setup>
import DemoPyPoolDemo from './components/DemoPyPoolDemo.vue'
</script>

<template>
  <div class="app">
    <DemoPyPoolDemo />

    <nav class="nav">
      <span class="nav__badge">release 方案</span>
    </nav>
  </div>
</template>

<style scoped>
.app {
  position: relative;
  width: 100%;
  height: 100vh;
  overflow: hidden;
}

.nav {
  position: absolute;
  bottom: 20px;
  left: 20px;
  z-index: 20;
  pointer-events: none;
  font-family: 'PingFang SC', 'Helvetica Neue', sans-serif;
}

.nav__badge {
  display: inline-block;
  padding: 8px 18px;
  border-radius: 18px;
  border: 1.5px solid rgba(26, 120, 184, 0.45);
  background: rgba(255, 255, 255, 0.88);
  color: #1a78b8;
  font-size: 13px;
  font-weight: 650;
  backdrop-filter: blur(8px);
  box-shadow: 0 2px 10px rgba(26, 80, 120, 0.08);
}
</style>
