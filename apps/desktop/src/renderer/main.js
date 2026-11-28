import './styles.css';
import { mountManagerView } from './managerView.js';
import { mountPopupView } from './popupView.js';

const root = document.getElementById('app');
const isPopup = window.location.hash === '#popup';

if (isPopup) {
  mountPopupView(root);
} else {
  mountManagerView(root);
}
