<script lang="ts">
  let {pixels}: {pixels:string} = $props()
  let canvas = $state<HTMLCanvasElement>()
  $effect(() => {
    const context = canvas?.getContext('2d')
    if (!context) return
    const rgb = atob(pixels)
    const image = context.createImageData(128,128)
    for (let pixel=0; pixel<128*128; pixel++) {
      const offset = pixel*4
      for (let channel=0; channel<3; channel++) image.data[offset+channel] = rgb.charCodeAt(pixel*3+channel)
      image.data[offset+3] = 255
    }
    context.putImageData(image,0,0)
  })
</script>

<canvas bind:this={canvas} width="128" height="128" aria-label="Contact photo"></canvas>
<style>
  canvas { display:block; width:4rem; height:4rem; border-radius:50%; }
</style>
