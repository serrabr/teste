const titles = [
  {
    title: "Além do Horizonte",
    type: "filme",
    year: 2025,
    genre: "Drama",
    rating: "8,4",
    duration: "1h 48min",
    description: "Quando o último trem parte, Maya descobre que alguns caminhos só aparecem quando a gente decide se perder.",
    label: "Destaque",
    colors: ["#35434a", "#c98968", "rgba(255,206,142,.75)"],
  },
  {
    title: "Maré de Agosto",
    type: "filme",
    year: 2024,
    genre: "Drama",
    rating: "8,1",
    duration: "1h 56min",
    description: "Em uma pequena vila costeira, três irmãos se reencontram para cuidar da antiga casa da família.",
    label: "Filme",
    colors: ["#244553", "#74a49e", "rgba(192,225,199,.7)"],
  },
  {
    title: "Órbita 9",
    type: "serie",
    year: 2025,
    genre: "Ficção científica",
    rating: "9,0",
    duration: "2 temporadas",
    description: "Uma equipe de exploradores recebe um sinal impossível vindo do lado escuro de uma lua distante.",
    label: "Série",
    colors: ["#182849", "#665a92", "rgba(195,173,255,.75)"],
  },
  {
    title: "O Último Farol",
    type: "filme",
    year: 2023,
    genre: "Mistério",
    rating: "7,8",
    duration: "1h 42min",
    description: "Uma restauradora encontra cartas escondidas em um farol abandonado e decide descobrir quem as escreveu.",
    label: "Filme",
    colors: ["#263b3b", "#bb805f", "rgba(239,197,135,.75)"],
  },
  {
    title: "Quase Domingo",
    type: "serie",
    year: 2024,
    genre: "Comédia",
    rating: "8,6",
    duration: "1 temporada",
    description: "Os moradores de um prédio antigo transformam cada pequeno imprevisto em um grande acontecimento.",
    label: "Série",
    colors: ["#61463b", "#dcae6c", "rgba(255,222,151,.8)"],
  },
  {
    title: "Jardim de Vidro",
    type: "filme",
    year: 2025,
    genre: "Fantasia",
    rating: "8,2",
    duration: "2h 03min",
    description: "Uma jovem botânica descobre uma estufa onde cada planta guarda a lembrança de alguém.",
    label: "Novo",
    colors: ["#294637", "#6ca278", "rgba(206,232,152,.72)"],
  },
  {
    title: "Pequenas Constelações",
    type: "serie",
    year: 2023,
    genre: "Drama",
    rating: "8,7",
    duration: "3 temporadas",
    description: "Quatro amigos atravessam mudanças, despedidas e recomeços em uma cidade que nunca dorme.",
    label: "Série",
    colors: ["#482f4d", "#cb7c80", "rgba(255,184,177,.72)"],
  },
  {
    title: "Rota Selvagem",
    type: "filme",
    year: 2024,
    genre: "Aventura",
    rating: "7,9",
    duration: "1h 51min",
    description: "Uma fotógrafa e um guia improvável seguem uma trilha esquecida até o coração da floresta.",
    label: "Filme",
    colors: ["#314635", "#9b995c", "rgba(212,197,120,.72)"],
  },
  {
    title: "A Casa das Janelas",
    type: "serie",
    year: 2025,
    genre: "Mistério",
    rating: "8,5",
    duration: "1 temporada",
    description: "Toda noite, uma janela diferente se ilumina na casa vazia do outro lado da rua.",
    label: "Série",
    colors: ["#34374a", "#8d6478", "rgba(222,167,174,.75)"],
  },
  {
    title: "Depois da Chuva",
    type: "filme",
    year: 2022,
    genre: "Drama",
    rating: "7,7",
    duration: "1h 39min",
    description: "Dois vizinhos fazem amizade enquanto tentam reconstruir suas vidas depois de uma tempestade.",
    label: "Filme",
    colors: ["#38434a", "#78999b", "rgba(191,216,208,.72)"],
  },
];

const grid = document.querySelector("#movie-grid");
const searchInput = document.querySelector("#search");
const genreFilter = document.querySelector("#genre-filter");
const count = document.querySelector("#catalog-count");
const emptyState = document.querySelector("#empty-state");
const dialog = document.querySelector("#detail-dialog");
let selectedType = "todos";
let toastTimeout;

function createCard(item, index) {
  const card = document.createElement("article");
  card.className = "movie-card";
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  card.setAttribute("aria-label", `Ver detalhes de ${item.title}`);
  card.dataset.index = String(index);

  const poster = document.createElement("div");
  poster.className = "poster";
  poster.style.setProperty("--poster-bg", `linear-gradient(145deg, ${item.colors[0]}, ${item.colors[1]})`);
  poster.style.setProperty("--poster-shape", item.colors[2]);
  poster.innerHTML = `<span class="poster-tag">${item.label}</span><span class="poster-figure" aria-hidden="true"></span>`;

  const wordmark = document.createElement("span");
  wordmark.className = "poster-wordmark";
  wordmark.textContent = item.title;
  poster.append(wordmark);

  const info = document.createElement("div");
  info.className = "card-info";
  const text = document.createElement("div");
  text.innerHTML = `<h3 class="card-title"></h3><p class="card-meta"></p>`;
  text.querySelector(".card-title").textContent = item.title;
  text.querySelector(".card-meta").textContent = `${item.year} · ${item.genre}`;
  const rating = document.createElement("span");
  rating.className = "card-rating";
  rating.innerHTML = `<span aria-hidden="true">★</span> ${item.rating}`;
  info.append(text, rating);
  card.append(poster, info);

  card.addEventListener("click", () => showDetails(item));
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      showDetails(item);
    }
  });
  return card;
}

function renderCatalog() {
  const query = searchInput.value.trim().toLocaleLowerCase("pt-BR");
  const genre = genreFilter.value;
  const filtered = titles.filter((item) => {
    const matchesType = selectedType === "todos" || item.type === selectedType;
    const matchesGenre = genre === "todos" || item.genre === genre;
    const matchesSearch = `${item.title} ${item.genre} ${item.year}`
      .toLocaleLowerCase("pt-BR")
      .includes(query);
    return matchesType && matchesGenre && matchesSearch;
  });

  grid.replaceChildren(...filtered.map((item) => createCard(item, titles.indexOf(item))));
  emptyState.hidden = filtered.length !== 0;
  count.textContent = `${filtered.length} ${filtered.length === 1 ? "título" : "títulos"}`;
}

function setType(type) {
  selectedType = type;
  document.querySelectorAll(".type-tab").forEach((tab) => {
    const selected = tab.dataset.type === type;
    tab.classList.toggle("is-selected", selected);
    tab.setAttribute("aria-pressed", String(selected));
  });
  document.querySelectorAll(".nav-link").forEach((link) => {
    const active = type === "todos"
      ? link.getAttribute("href") === "#inicio"
      : link.dataset.navType === type;
    link.classList.toggle("is-active", active);
  });
  renderCatalog();
}

function showDetails(item) {
  document.querySelector("#dialog-poster").style.setProperty(
    "--poster-bg",
    `linear-gradient(145deg, ${item.colors[0]}, ${item.colors[1]})`,
  );
  document.querySelector("#dialog-kicker").textContent = item.type === "filme" ? "Filme" : "Série";
  document.querySelector("#dialog-title").textContent = item.title;
  document.querySelector("#dialog-meta").textContent =
    `${item.year} · ${item.genre} · ${item.duration} · ★ ${item.rating}`;
  document.querySelector("#dialog-description").textContent = item.description;
  dialog.showModal();
}

document.querySelectorAll(".type-tab").forEach((tab) => {
  tab.addEventListener("click", () => setType(tab.dataset.type));
});

document.querySelectorAll(".nav-link").forEach((link) => {
  link.addEventListener("click", () => {
    setType(link.dataset.navType || "todos");
  });
});

searchInput.addEventListener("input", renderCatalog);
genreFilter.addEventListener("change", renderCatalog);
document.querySelector("#dialog-close").addEventListener("click", () => dialog.close());
dialog.addEventListener("click", (event) => {
  if (event.target === dialog) dialog.close();
});

document.querySelector("#clear-filters").addEventListener("click", () => {
  searchInput.value = "";
  genreFilter.value = "todos";
  setType("todos");
});

document.querySelector("#mobile-search").addEventListener("click", () => {
  const searchBox = document.querySelector(".search-box");
  searchBox.style.display = "flex";
  searchBox.style.position = "absolute";
  searchBox.style.top = "50%";
  searchBox.style.right = "5%";
  searchBox.style.width = "min(270px, 68vw)";
  searchBox.style.zIndex = "4";
  searchBox.style.transform = "translateY(-50%)";
  searchInput.focus();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && window.matchMedia("(max-width: 620px)").matches) {
    const searchBox = document.querySelector(".search-box");
    if (document.activeElement === searchInput && !searchInput.value) {
      searchBox.style.display = "";
      searchBox.style.position = "";
      searchBox.style.top = "";
      searchBox.style.right = "";
      searchBox.style.width = "";
      searchBox.style.zIndex = "";
      searchBox.style.transform = "";
    }
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchInput.focus();
  }
});

renderCatalog();
