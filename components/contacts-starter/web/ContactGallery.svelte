<script module lang="ts">
  export type Photo = {pixels:string;caption:string}
  export type Gallery = {primaryCaption:string;additional:Photo[]}
</script>

<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import ContactPhoto from './ContactPhoto.svelte'

  let {photos, edit = false, onchange, onupload, pending = false}: {
    photos: Photo[]
    edit?: boolean
    onchange?: (photos:Photo[]) => void
    onupload?: (event:Event) => void
    pending?: boolean
  } = $props()
  let viewer = $state(false)
  let viewed = $state<Photo>()

  function move(from:number,to:number) {
    const updated = [...photos]
    const [photo] = updated.splice(from,1)
    updated.splice(to,0,photo)
    onchange?.(updated)
  }
</script>

{#if photos.length}
  <ul class="gallery" aria-label="Contact photographs">
    {#each photos as photo,index}
      <li>
        <button class="preview" type="button" aria-label={`Enlarge photograph ${index+1}`}
          onclick={() => {viewed=photo; viewer=true}}>
          <ContactPhoto pixels={photo.pixels}/>
        </button>
        <span>{index===0 ? 'Primary photo' : `Photo ${index+1}`}</span>
        {#if edit}
          <label>Caption for photo {index+1}
            <input value={photo.caption} maxlength="160" oninput={event => {
              const caption = event.currentTarget.value
              onchange?.(photos.map((entry,i) => i===index ? {...entry,caption} : entry))
            }}>
          </label>
          <div class="fp-actions">
            {#if index > 0}
              <Button onclick={() => move(index,0)} disabled={pending}>Make primary</Button>
              {#if index > 1}<Button onclick={() => move(index,index-1)} disabled={pending}>Move earlier</Button>{/if}
              {#if index < photos.length-1}<Button onclick={() => move(index,index+1)} disabled={pending}>Move later</Button>{/if}
            {/if}
            <Button aria-label={index===0 ? 'Remove photo' : `Remove photo ${index+1}`}
              onclick={() => onchange?.(photos.filter((_,i) => i!==index))} disabled={pending}>Remove</Button>
          </div>
        {:else if photo.caption}<span>{photo.caption}</span>{/if}
      </li>
    {/each}
  </ul>
{/if}
{#if edit}
  <label>Contact photo <input type="file" accept="image/png,image/jpeg,image/webp" onchange={onupload}
    disabled={pending || photos.length>=4}></label>
  <p>Up to four photographs. Choose PNG, JPEG or WebP under 5 MB.</p>
{/if}
<Dialog bind:open={viewer} title="Contact photograph">
  {#if viewed}
    <div class="enlarged"><ContactPhoto pixels={viewed.pixels}/></div>
    {#if viewed.caption}<p>{viewed.caption}</p>{/if}
  {/if}
  {#snippet footer()}<Button onclick={() => viewer=false}>Close</Button>{/snippet}
</Dialog>

<style>
  .gallery { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,8rem),1fr)); padding:0; margin:0; list-style:none; gap:.65rem; }
  li { display:grid; align-content:start; justify-items:start; gap:.35rem; min-width:0; overflow-wrap:anywhere; }
  .preview { background:transparent; padding:0; border:0; border-radius:50%; cursor:pointer; }
  .enlarged :global(canvas) { width:min(75vw,20rem); height:auto; border-radius:var(--radius); }
  p { margin:.25rem 0; }
</style>
